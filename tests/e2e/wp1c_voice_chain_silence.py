"""Shared by the browser tests that use real Web Audio."""
# Silent for certain, while keeping real Web Audio timing: everything reaching the speakers goes through zero gain.
SILENT = """
window.speechSynthesis && Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: { speak() {}, cancel() {} } });
const connect = AudioNode.prototype.connect;
AudioNode.prototype.connect = function (dest, ...rest) {
  if (dest instanceof AudioDestinationNode) {
    const mute = this.context.createGain(); mute.gain.value = 0; connect.call(mute, dest);
    window.__muted = (window.__muted || 0) + 1;
    return connect.call(this, mute, ...rest);
  }
  return connect.call(this, dest, ...rest);
};
window.__silentReady = true;
"""
