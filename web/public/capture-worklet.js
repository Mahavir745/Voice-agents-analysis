// Mic capture: forwards raw mono Float32 frames (device sample rate) to the main thread,
// which resamples to 16 kHz with the shared, unit-tested StreamResampler.
class CaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor('capture-processor', CaptureProcessor);
