// Length-prefixed mono Opus -> the output side of GlassMicrophone.driver.
// Glass still owns the default input selection. Never open a fallback device.
#include <CoreAudio/CoreAudio.h>
#include <CoreAudio/HostTime.h>
#include <CoreFoundation/CoreFoundation.h>
#include <opus/opus.h>
#include <limits.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum {
    RATE = 48000, FRAME = RATE / 50, MAX_PACKET = 512,
    PREFILL = 4, LIMIT = 30, SLOTS = 32
};
_Static_assert(ATOMIC_POINTER_LOCK_FREE == 2 && ATOMIC_LLONG_LOCK_FREE == 2,
               "CoreAudio needs lock-free queue operations");

typedef unsigned long long Count;
typedef struct {
    Count seq;
    UInt64 arrived;
    bool quiet;
    opus_int16 pcm[FRAME];
} Block;

// One producer (stdin), one consumer (HAL). Each owns one private block.
// Exchanging a slot, even when overwriting an old packet, transfers sole
// ownership of its samples. Neither thread waits for the other to finish.
typedef struct {
    Block pool[SLOTS + 2];
    _Atomic(Block *) slot[SLOTS];
    _Atomic Count published;
    UInt64 maxAge;

    Block *writing;
    Count packets;
    int peak;

    Block *reading;
    Count taken, dropped, underruns, rendered, trimmedMs;
    unsigned offset, waiting;
    bool playing;
} Sink;

static void init(Sink *s) {
    atomic_init(&s->published, 0);
    for (int i = 0; i < SLOTS; i++) atomic_init(&s->slot[i], &s->pool[i]);
    s->reading = &s->pool[SLOTS];
    s->writing = &s->pool[SLOTS + 1];
    s->offset = FRAME;
    s->maxAge = AudioConvertNanosToHostTime(600000000);
}

static void publish(Sink *s, UInt64 now) {
    Block *b = s->writing;
    int peak = 0;
    for (unsigned i = 0; i < FRAME; i++) {
        int level = abs((int)b->pcm[i]);
        if (level > peak) peak = level;
    }
    if (peak > s->peak) s->peak = peak;
    b->quiet = peak <= 16; // below -66 dBFS throughout this block
    b->arrived = now;
    b->seq = ++s->packets;
    s->writing = atomic_exchange_explicit(&s->slot[s->packets % SLOTS], b, memory_order_acq_rel);
    atomic_store_explicit(&s->published, s->packets, memory_order_release);
}

static bool expired(const Sink *s, const Block *b, UInt64 now) {
    return now > b->arrived && now - b->arrived > s->maxAge;
}

static bool next_block(Sink *s, UInt64 now, unsigned requested) {
    Count head = atomic_load_explicit(&s->published, memory_order_acquire);
    if (head <= s->taken) return false;
    // Start with 60 ms of headroom. After a late packet, the gap itself has
    // already added latency. At most one extra packet is needed on resumption.
    // Wait by sample count as well so that a short utterance is not stranded.
    unsigned target = s->taken ? 2 : PREFILL;
    if (!s->playing && head - s->taken < target && s->waiting < (target - 1) * FRAME) {
        s->waiting += requested;
        return false;
    }
    s->waiting = 0;
    if (head - s->taken > LIMIT) {
        s->dropped += head - s->taken - PREFILL;
        s->taken = head - PREFILL;
    }
    while (s->taken < head) {
        Count want = s->taken + 1;
        bool quietBefore = s->reading->quiet;
        Block *b = atomic_exchange_explicit(&s->slot[want % SLOTS], s->reading, memory_order_acq_rel);
        s->reading = b;
        // A producer wrapping around since the snapshot can deliver a newer block.
        s->dropped += b->seq - want;
        s->taken = b->seq;
        if (expired(s, b, now)) {
            s->dropped++;
            continue;
        }
        s->offset = 0;
        // Recover excess delay gradually during a pause only. Never trim
        // voiced audio or wait for a high-water mark to start playback.
        if (head >= b->seq + 10 && quietBefore && b->quiet) {
            s->offset = RATE / 500;
            s->trimmedMs += 2;
        }
        s->playing = true;
        return true;
    }
    return false;
}

// No allocations, locking, decoding, logging or input reads on the audio thread.
static void fill(Sink *s, AudioBufferList *out, UInt64 now) {
    unsigned frames = UINT_MAX;
    for (UInt32 i = 0; i < out->mNumberBuffers; i++) {
        AudioBuffer *b = &out->mBuffers[i];
        if (!b->mData || !b->mNumberChannels) continue;
        unsigned n = b->mDataByteSize / sizeof(float) / b->mNumberChannels;
        if (n < frames) frames = n;
        memset(b->mData, 0, b->mDataByteSize);
    }
    if (!frames || frames == UINT_MAX) return;
    if (s->offset < FRAME && expired(s, s->reading, now)) {
        s->dropped++;
        s->offset = FRAME;
    }
    unsigned at = 0;
    while (at < frames) {
        if (s->offset == FRAME && !next_block(s, now, frames - at)) {
            if (s->playing) s->underruns++;
            s->playing = false;
            return;
        }
        unsigned n = FRAME - s->offset;
        if (n > frames - at) n = frames - at;
        for (UInt32 i = 0; i < out->mNumberBuffers; i++) {
            AudioBuffer *b = &out->mBuffers[i];
            if (!b->mData || !b->mNumberChannels) continue;
            float *dst = (float *)b->mData + at * b->mNumberChannels;
            for (unsigned j = 0; j < n; j++) {
                float v = s->reading->pcm[s->offset + j] * (1.0f / 32768.0f);
                for (UInt32 c = 0; c < b->mNumberChannels; c++) *dst++ = v;
            }
        }
        at += n;
        s->offset += n;
        if (s->offset == FRAME) s->rendered++;
    }
}

static OSStatus render(AudioDeviceID device, const AudioTimeStamp *now,
                       const AudioBufferList *input, const AudioTimeStamp *inputTime,
                       AudioBufferList *out, const AudioTimeStamp *outputTime, void *context) {
    (void)device; (void)now; (void)input; (void)inputTime; (void)outputTime;
    if (out) fill(context, out, AudioGetCurrentHostTime());
    return noErr;
}

static bool get_property(AudioObjectID object, AudioObjectPropertySelector selector,
                         AudioObjectPropertyScope scope, void *dest, UInt32 size) {
    AudioObjectPropertyAddress addr = {selector, scope, kAudioObjectPropertyElementMain};
    UInt32 actual = size;
    return AudioObjectGetPropertyData(object, &addr, 0, NULL, &actual, dest) == noErr && actual == size;
}

// Resolve only this UID. Check the driver's client-facing format, not its
// internal signed-16 representation. Don't request a sample-rate change.
static bool find_glass(AudioDeviceID *device) {
    CFStringRef uid = CFSTR("dev.glassdesk.microphone");
    AudioObjectPropertyAddress addr = { kAudioHardwarePropertyTranslateUIDToDevice,
        kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    UInt32 size = sizeof(*device);
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, sizeof(uid), &uid,
                                   &size, device) != noErr || size != sizeof(*device) ||
        *device == kAudioObjectUnknown) return false;

    AudioStreamID stream;
    AudioStreamBasicDescription f;
    return get_property(*device, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput,
                        &stream, sizeof(stream)) &&
           get_property(stream, kAudioStreamPropertyVirtualFormat, kAudioObjectPropertyScopeGlobal,
                        &f, sizeof(f)) &&
           f.mFormatID == kAudioFormatLinearPCM && f.mSampleRate == RATE &&
           (f.mFormatFlags & kAudioFormatFlagIsFloat) && f.mBitsPerChannel == 32 &&
           f.mChannelsPerFrame == 2 && f.mBytesPerFrame == sizeof(float) *
               ((f.mFormatFlags & kAudioFormatFlagIsNonInterleaved) ? 1 : 2);
}

static bool play(Sink *s, OpusDecoder *decoder, bool test) {
    unsigned char prefix[2], packet[MAX_PACKET];
    for (;;) {
        size_t got = fread(prefix, 1, sizeof(prefix), stdin);
        if (got == 0 && feof(stdin) && !ferror(stdin)) return true;
        if (got != sizeof(prefix)) return false;
        size_t n = ((size_t)prefix[0] << 8) | prefix[1];
        if (!n || n > sizeof(packet) || fread(packet, 1, n, stdin) != n) return false;
        if (opus_packet_get_nb_channels(packet) != 1 ||
            opus_packet_get_nb_samples(packet, (opus_int32)n, RATE) != FRAME ||
            opus_decode(decoder, packet, (opus_int32)n, s->writing->pcm, FRAME, 0) != FRAME) return false;
        publish(s, AudioGetCurrentHostTime());
        if (test) {
            float pcm[FRAME * 2];
            AudioBufferList out = { 1, {{2, sizeof(pcm), pcm}} };
            fill(s, &out, AudioGetCurrentHostTime());
        }
    }
}

int main(int argc, char **argv) {
    bool test = argc == 2 && strcmp(argv[1], "--test") == 0;
    bool check = argc == 2 && strcmp(argv[1], "--check") == 0;
    if (argc != 1 && !test && !check) {
        fputs("usage: glass-voice-sink [--check | --test]\n", stderr);
        return 2;
    }
    AudioDeviceID device = kAudioObjectUnknown;
    if (!test && !find_glass(&device)) {
        fputs("Glass Microphone output unavailable or incompatible\n", stderr);
        return 1;
    }
    if (check) return puts("READY") == EOF ? 1 : 0;

    static Sink sink;
    init(&sink);
    int error;
    OpusDecoder *decoder = opus_decoder_create(RATE, 1, &error);
    if (!decoder) {
        fprintf(stderr, "Opus decoder initialization failed (%d)\n", error);
        return 1;
    }
    AudioDeviceIOProcID proc = NULL;
    if (!test) {
        OSStatus result = AudioDeviceCreateIOProcID(device, render, &sink, &proc);
        if (result == noErr && !proc) result = kAudioHardwareBadDeviceError;
        if (result == noErr) {
            // Glass Microphone has one input stream. Disable it only for this
            // IOProc, so HAL never delivers input samples to this process.
            AudioObjectPropertyAddress addr = { kAudioDevicePropertyIOProcStreamUsage,
                kAudioObjectPropertyScopeInput, kAudioObjectPropertyElementMain };
            AudioHardwareIOProcStreamUsage usage = { (void *)proc, 1, { 0 } };
            result = AudioObjectSetPropertyData(device, &addr, 0, NULL, sizeof(usage), &usage);
        }
        if (result == noErr) result = AudioDeviceStart(device, proc);
        if (result != noErr) {
            if (proc) AudioDeviceDestroyIOProcID(device, proc);
            opus_decoder_destroy(decoder);
            fprintf(stderr, "Glass Microphone output start failed (%d)\n", (int)result);
            return 1;
        }
    }
    bool ok = puts("READY") != EOF && fflush(stdout) == 0 && play(&sink, decoder, test);
    if (!ok) fputs("Invalid or incomplete Opus input, or broken pipe\n", stderr);
    if (proc) {
        if (AudioDeviceStop(device, proc) != noErr) ok = false;
        if (AudioDeviceDestroyIOProcID(device, proc) != noErr) ok = false;
    }
    opus_decoder_destroy(decoder);
    printf("STATS {\"packets\":%llu,\"samples\":%llu,\"dropped\":%llu,"
           "\"underruns\":%llu,\"rendered\":%llu,\"trimmedMs\":%llu,\"peak\":%d}\n",
           sink.packets, sink.packets * FRAME, sink.dropped, sink.underruns, sink.rendered,
           sink.trimmedMs, sink.peak);
    return ok ? 0 : 1;
}
