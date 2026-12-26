---
name: Promo video maker
description: Make a short promo video (Reels/TikTok/Shorts) - script, AI clips or product photos, voice-over, captions, music, final mp4.
version: 1.0.0
metadata:
  category: Marketing
  tags: [video, reels, tiktok, promo, voice-over]
  needs: [video_edit, text_to_speech]
---
# Promo video maker

## 1. Brief
Product/offer, audience, platform (9:16 for Reels/TikTok/Shorts, 16:9 for YouTube, 1:1 for feeds), length (15-30 s), tone, the call to action, and the material available (product photos, existing clips, logo).

## 2. Script (show it before spending money)
A table of 3-6 shots: seconds, what is on screen, on-screen text, voice-over line. Hook in the first 2 seconds; CTA at the end.
If shots need `video_generate`, state the number of AI clips and seconds, since each second costs money, and wait for a yes.

## 3. Make the parts
- Product photos available: `video_edit` slideshow (seconds_each 2-3, the chosen aspect), or `video_generate` with start_image = the photo for a moving product shot.
- No material: `video_generate` per shot with a detailed prompt (subject, action, camera move, light, style). Keep the same look words in every prompt for consistency.
- Voice-over: `text_to_speech` with save_as `video/voiceover.mp3` (natural, short sentences).

## 4. Assemble with video_edit
1. `join` the clips in order (aspect set).
2. `caption` for the key on-screen texts (start/end seconds) or `subtitles` from an .srt you write from the voice-over lines.
3. `add_audio` the voice-over (mode mix); music under speech at volume 0.2-0.3 if the user gave a music file.
4. `info` to check the length, then `send_file` the final mp4 (and a `thumbnail`).

Tell the user what each AI clip cost when the tool reports it.
