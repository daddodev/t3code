# Voice input

Press the microphone or `mod+shift+d` on web or desktop. **Stop** lets you review the draft. **Send** finishes and submits immediately. Escape discards. Browser recording needs HTTPS or localhost. Use desktop for remote HTTP hosts.

## Choose where audio goes

Open **Settings → Voice → Transcribe with** (**Transcribe on** on mobile).

- **On device**. Mobile defaults to local recognition on iOS 26+ or Android 12+ with compatible Google speech services. Keep Android open. macOS 26+ desktop also offers Apple Speech.
- **Connected environment**. Select the machine and download a model there. The host discards audio after transcription and won't silently switch hosts. M4A needs FFmpeg on the host's `PATH`.
- **Cloud**. Configure a key or [secret](./secrets.md) on the environment. It forwards audio to OpenAI, Grok, OpenRouter or ElevenLabs.

**Clean up transcripts** sends the transcript and surrounding draft to a [text generation model](./text-generation.md), even after local dictation. Leave it off to avoid that extra request.

## Send a recording

Enable **Raw audio** for compatible models. Recordings can upload as soon as attached, skip transcription and remain in sent messages. Other models still dictate. Codex needs a CLI connection for audio. [Antigravity](./providers-antigravity.md#skills-and-attachments) allows 20 MiB per audio file. Audio-capable ACP agents receive up to 10 MiB of WAV per message.

## Recover a recording

T3 Code saves the audio of every dictation on the device you speak into, while you speak. If the transcription fails, the server restarts or the connection drops, press **Retry** beside the microphone. If the page reloads or the browser crashes, T3 Code tells you when it opens again.

**Settings → Voice → Saved recordings** lists them. From there you can play, download (or share, on mobile), transcribe or delete each one. Transcribing uses the destination and language you have selected now, so you can change either and try again.

- Recordings that were never transcribed stay for 30 days. The others, including ones you cancelled, stay for 7 days. Above 1 GB, T3 Code deletes the oldest transcribed ones first, and never an untranscribed one from the last week.
- They stay in that browser or app and are not synced. Clearing the browser's site data deletes them, a private window keeps them only until you close it, and a phone's own backup may include them.
- On mobile, an app that closes in the middle of a recording can leave a file that no longer plays, most likely on iOS.

## Troubleshooting

Under **Settings → Voice → Advanced**, use **Test microphone** for local playback, check microphone priority and choose **Models → Use model** after downloading. Add unusual terms to your dictionary. To hide the microphone turn off both transcription and raw audio, or disable **Enable dictation** on mobile.
