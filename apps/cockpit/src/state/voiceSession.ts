// Facade keeps the test-only reset hook in voiceSessionCore out of lazy chunks.
export {
  cancelRecording,
  clearQueuedSubmit,
  completeRemoteDictation,
  dismissError,
  getVoiceLevelSnapshot,
  getVoiceSnapshot,
  pressHotkey,
  queueSubmitAfterVoice,
  releaseHotkey,
  remoteState,
  skipCleanup,
  startFromPane,
  startRecording,
  stopRecording,
  subscribeVoiceLevels,
  useVoiceSession,
} from "./voiceSessionCore.ts";
