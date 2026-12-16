// Run the production queue with virtual arrival and playback clocks. No device IO.
#define main sink_entry
#include "../native/glass-voice/sink.c"
#undef main
#include <assert.h>

static UInt64 at(unsigned ms) { return AudioConvertNanosToHostTime(ms * 1000000ULL); }
static void send_frame(Sink *s, unsigned ms) {
    for (unsigned i = 0; i < FRAME; i++) s->writing->pcm[i] = (opus_int16)(s->packets + 1);
    publish(s, at(ms));
}
static float render_10ms(Sink *s, unsigned ms) {
    float pcm[FRAME];
    AudioBufferList out = { 1, {{2, sizeof(pcm), pcm}} };
    fill(s, &out, at(ms));
    for (unsigned i = 0; i < FRAME; i += 2) assert(pcm[i] == pcm[i + 1]);
    return pcm[0] * 32768;
}

int main(void) {
    Sink s = {0};
    init(&s);
    // A relay stalls 180 ms once per second and flushes everything in order.
    unsigned next = 0, samples = 0;
    for (unsigned t = 0; t < 10500; t += 10) {
        if (t % 1000 < 400 || t % 1000 >= 580)
            while (next <= t && next < 10000) { send_frame(&s, t); next += 20; }
        float sample = render_10ms(&s, t);
        if (sample) {
            assert(t >= 60 && sample == 1 + samples / 2);
            samples++;
        }
    }
    assert(samples == 1000 && s.rendered == 500 && s.dropped == 0 && s.trimmedMs == 0);
    assert(s.underruns <= 2); // A single rebuffer, plus the end of the test.
    Sink burst = {0};
    init(&burst);
    for (unsigned i = 0; i < 40; i++) send_frame(&burst, 10);
    assert(render_10ms(&burst, 20) == 37 && burst.dropped == 36);
    assert(render_10ms(&burst, 650) == 0 && burst.dropped == 40);
    Sink gap = {0};
    init(&gap);
    for (unsigned i = 0; i < 25; i++) send_frame(&gap, 10);
    for (unsigned t = 10; t < 550; t += 10) render_10ms(&gap, t);
    assert(gap.dropped == 0 && gap.rendered == 25 && gap.trimmedMs == 28);
    Sink short_word = {0};
    init(&short_word);
    send_frame(&short_word, 20);
    for (unsigned t = 20; t < 80; t += 10) assert(render_10ms(&short_word, t) == 0);
    assert(render_10ms(&short_word, 80) == 1);
    puts("OK    500 frames, relay jitter, queue overflow, stale frames and short utterances");
    return 0;
}
