---
description: "Make a 15-second produce spot with five first frames, a macro texture shot and a continuous music track. No narration."
title: "Fresh Produce in Five Shots"
summary: "Make a 15-second produce spot with five first frames, a macro texture shot and a continuous music track. No narration."
category: ["Food and fresh produce", "Fresh fruit and vegetables"]
tags: ["Workflow", "Macro close-up", "No narration"]
keywords: ["fruit", "food", "produce", "berries", "macro", "size comparison", "workflow", "snack"]
---

# Fresh Produce in Five Shots

Use for fresh produce or snacks where surface texture, size or ripeness can be shown visually. Ask for a product photo, name, short headline, a fair comparison and a verified delivery or service detail. If the user has only a catalog entry, derive a headline from its stated attributes. Render display text in the requested output language.

| Time | First frame | Motion |
|---|---|---|
| 0–3 s | Center the product on a dark background with a short bold headline. | Slow push in; the lettering stays still. |
| 3–6 s | Place the product and a clearly labeled comparison side by side. | Hold the frame steady. |
| 6–9 s | Show surface bloom, fuzz or a juicy cut section with side or back light. | Glide gently across the texture. |
| 9–12 s | A presenter holds the product in soft natural light. | Bring it gently toward the camera. |
| 12–15 s | Center the product with its name and the verified service detail. | Pull back and settle on the end card. |

Use the product image as the reference for **all five** first frames. Put the lettering in the image prompt. Motion prompts describe the movement only. Each clip uses one camera move and the corresponding three-second music segment. Preserve scale, shape, color and texture throughout.

### Workflow

Present the frames, motion and timing for approval. Substitute the actual headline, comparison and service detail into the image prompts below. Use the bundled track or the user's music, then run `execute_workflow`.

```json
{
  "version": 1,
  "output": {"width": 720, "height": 1280, "fps": 30},
  "nodes": [
    {"id": "seg1", "type": "trim_audio", "params": {"audio": "skill:custom-fruit-hook-workflow/bgm/fruit-hook-bgm.m4a", "start": 0, "duration": 3}},
    {"id": "seg2", "type": "trim_audio", "params": {"audio": "skill:custom-fruit-hook-workflow/bgm/fruit-hook-bgm.m4a", "start": 3, "duration": 3}},
    {"id": "seg3", "type": "trim_audio", "params": {"audio": "skill:custom-fruit-hook-workflow/bgm/fruit-hook-bgm.m4a", "start": 6, "duration": 3}},
    {"id": "seg4", "type": "trim_audio", "params": {"audio": "skill:custom-fruit-hook-workflow/bgm/fruit-hook-bgm.m4a", "start": 9, "duration": 3}},
    {"id": "seg5", "type": "trim_audio", "params": {"audio": "skill:custom-fruit-hook-workflow/bgm/fruit-hook-bgm.m4a", "start": 12, "duration": 3}},
    {"id": "img1", "type": "gen_image", "params": {"prompt": "Extreme macro of the product on a dark studio backdrop with side-backlight. Put the approved short headline in bold white type above the product. Vertical 9:16.", "reference": "@product"}},
    {"id": "img2", "type": "gen_image", "params": {"prompt": "On a dark background show the comparison item on the left and the referenced product on the right, with accurate sizes and approved comparison labels.", "reference": "@product"}},
    {"id": "img3", "type": "gen_image", "params": {"prompt": "Ultra macro of the product surface or cut flesh. Side-backlight reveals texture against a dark background. No text.", "reference": "@product"}},
    {"id": "img4", "type": "gen_image", "params": {"prompt": "A presenter holds the referenced product toward the camera in soft natural light. Medium shot, vertical frame, no text.", "reference": "@product"}},
    {"id": "img5", "type": "gen_image", "params": {"prompt": "Center the product on a clean background. Set the approved product name and service detail in bold type. Vertical end card.", "reference": "@product"}},
    {"id": "vid1", "type": "gen_video", "params": {"prompt": "Static/slow push-in on the product, macro, no camera shake, text already baked in the frame stays still.", "first_frame": "$img1", "audio": "$seg1", "ratio": "9:16"}},
    {"id": "vid2", "type": "gen_video", "params": {"prompt": "Static fixed camera, subtle breathing motion only, the size comparison holds steady.", "first_frame": "$img2", "audio": "$seg2", "ratio": "9:16"}},
    {"id": "vid3", "type": "gen_video", "params": {"prompt": "Very slow push-in or gentle glide across the juicy macro surface, single move, no slow-motion gimmicks.", "first_frame": "$img3", "audio": "$seg3", "ratio": "9:16"}},
    {"id": "vid4", "type": "gen_video", "params": {"prompt": "The model gently brings the product closer toward the camera, slight lean-in, natural real-time pace.", "first_frame": "$img4", "audio": "$seg4", "ratio": "9:16"}},
    {"id": "vid5", "type": "gen_video", "params": {"prompt": "Slow dolly-out to the endcard, product centered, motion settles to a stop as the shot ends.", "first_frame": "$img5", "audio": "$seg5", "ratio": "9:16"}},
    {"id": "final", "type": "concat", "params": {"videos": ["$vid1", "$vid2", "$vid3", "$vid4", "$vid5"]}}
  ],
  "result": "$final"
}
```

Verify that each `vidN` points to its own `imgN` and `segN`, and that the five clips play in order. Use the segment audio for audio-driven generation; do not request a second soundtrack. To revise one beat, pin unaffected nodes with `reuse` and rerun that beat and its dependents. For a motion-only change, reuse the original first frame or extract a still using `media_edit`. If text is inaccurate, simplify the headline or add it during editing.
