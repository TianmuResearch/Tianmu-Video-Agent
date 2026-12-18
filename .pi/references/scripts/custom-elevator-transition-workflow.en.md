---
description: "Build five elevator looks from one anchor image. Animate each frame to a three-second music segment and join the clips."
title: "Elevator Outfit Changes \u2014 Shot by Shot"
summary: "Build five elevator looks from one anchor image. Animate each frame to a three-second music segment and join the clips."
category: ["Apparel and underwear", "Womenswear"]
tags: ["Workflow", "Outfit changes", "No narration"]
keywords: ["elevator", "fashion", "outfit", "lookbook", "workflow", "shot by shot", "transition"]
---

# Elevator Outfit Changes — Shot by Shot

Choose this workflow for one featured garment shown in five ways. Get the product photo and agree on the outfits. Show the five beats before running the graph. Each beat lasts three seconds, with one action and a fixed, centered view of the doorway. Use the same model, hair, light and elevator throughout.

| Beat | Wardrobe and action |
|---|---|
| 1 | Show the garment on its own, fully visible from head to toe. Walk out from the back of the elevator. |
| 2 | Add a white T-shirt, white sneakers and a canvas tote for a casual look. |
| 3 | Add an open tailored jacket and a work bag; briefly adjust the sunglasses. |
| 4 | Use an open pale cardigan and pearls for a softer look. |
| 5 | Finish with a leather jacket and chain bag. Stop at the doorway, plant both feet and lift the chin. |

Generate the clean first anchor from `@product`. Use that **same** `$img1` for every other styling frame. Avoid chaining one restyled frame into the next. Keep the hero garment unobstructed, the camera outside the elevator and the model fully in view. Specify natural walking speed and a locked camera in every motion prompt. End beats 1–4 mid-stride as the model passes the lens; reserve the stationary pose for beat 5. Keep the screen free of text.

### Audio-driven workflow

Split the supplied 15-second track into five consecutive segments. Each video takes its own frame and matching audio segment. The audio sets the shot length. Concatenate in order without mixing a second copy of the music. Substitute the user's music URL for the bundled track if requested.

```json
{
  "version": 1,
  "output": {"width": 720, "height": 1280, "fps": 30},
  "nodes": [
    {"id": "seg1", "type": "trim_audio", "params": {"audio": "skill:custom-elevator-transition-workflow/bgm/elevator-transition-bgm.m4a", "start": 0, "duration": 3}},
    {"id": "seg2", "type": "trim_audio", "params": {"audio": "skill:custom-elevator-transition-workflow/bgm/elevator-transition-bgm.m4a", "start": 3, "duration": 3}},
    {"id": "seg3", "type": "trim_audio", "params": {"audio": "skill:custom-elevator-transition-workflow/bgm/elevator-transition-bgm.m4a", "start": 6, "duration": 3}},
    {"id": "seg4", "type": "trim_audio", "params": {"audio": "skill:custom-elevator-transition-workflow/bgm/elevator-transition-bgm.m4a", "start": 9, "duration": 3}},
    {"id": "seg5", "type": "trim_audio", "params": {"audio": "skill:custom-elevator-transition-workflow/bgm/elevator-transition-bgm.m4a", "start": 12, "duration": 3}},
    {"id": "img1", "type": "gen_image", "params": {"prompt": "Full-length model wearing the referenced garment unobstructed, fine necklace and heels, centered inside an open elevator. Warm ceiling light, cool metal walls. No text.", "reference": "@product"}},
    {"id": "vid1", "type": "gen_video", "params": {"prompt": "Static fixed camera, no camera movement. The model takes long confident runway strides from inside the elevator straight toward the camera, arms swinging loosely and naturally with each step, shoulders relaxed, long hair swaying softly, at a normal real-time pace, no slow motion. As she comes close to the camera she turns slightly to one side and keeps walking past the lens; the shot ends mid-motion while she is slightly turned sideways, no pause, no pose.", "first_frame": "$img1", "audio": "$seg1", "ratio": "9:16"}},
    {"id": "img2", "type": "gen_image", "params": {"prompt": "Same model and elevator. Add white T-shirt, sneakers and canvas tote. Keep the garment visible. No text.", "reference": "$img1"}},
    {"id": "vid2", "type": "gen_video", "params": {"prompt": "Static fixed camera, no camera movement. The model takes brisk confident strides from inside the elevator straight toward the camera, both arms swinging loosely and naturally with each step, her canvas tote swaying on her shoulder, long hair flowing softly, at a normal real-time pace, no slow motion. As she comes close to the camera she turns slightly to one side and keeps walking past the lens; the shot ends mid-motion while she is slightly turned sideways, no pause, no pose.", "first_frame": "$img2", "audio": "$seg2"}},
    {"id": "img3", "type": "gen_image", "params": {"prompt": "Same model and elevator. Add an open tailored jacket, sunglasses and briefcase. No text.", "reference": "$img1"}},
    {"id": "vid3", "type": "gen_video", "params": {"prompt": "Static fixed camera, no camera movement. The model takes long confident runway strides from inside the elevator straight toward the camera, arms swinging loosely and naturally with each step, briefly raising one hand to touch her sunglasses midway before her arm swings back naturally, long hair moving softly, at a normal real-time pace, no slow motion. As she comes close to the camera she turns slightly to one side and keeps walking past the lens; the shot ends mid-motion while she is slightly turned sideways, no pause, no pose.", "first_frame": "$img3", "audio": "$seg3"}},
    {"id": "img4", "type": "gen_image", "params": {"prompt": "Same model and elevator. Add a pale open cardigan and pearls. No text.", "reference": "$img1"}},
    {"id": "vid4", "type": "gen_video", "params": {"prompt": "Static fixed camera, no camera movement. The model takes soft yet confident strides from inside the elevator straight toward the camera, arms swinging loosely and naturally with each step, shoulders relaxed, her long skirt swaying lightly, long hair flowing softly, at a normal real-time pace, no slow motion. As she comes close to the camera she turns slightly to one side and keeps walking past the lens; the shot ends mid-motion while she is slightly turned sideways, no pause, no pose.", "first_frame": "$img4", "audio": "$seg4"}},
    {"id": "img5", "type": "gen_image", "params": {"prompt": "Same model and elevator. Add a leather jacket and chain bag, keeping the garment visible. No text.", "reference": "$img1"}},
    {"id": "vid5", "type": "gen_video", "params": {"prompt": "Static fixed camera, no camera movement. The model takes strong confident runway strides from inside the elevator straight toward the camera, arms swinging loosely and naturally with each step, shoulders relaxed, long hair moving softly, at a normal real-time pace, no slow motion. She comes to a natural stop facing the camera near the doorway, plants her feet, then slowly lifts her chin and tilts her head upward with a cool effortless attitude, standing tall as the shot ends.", "first_frame": "$img5", "audio": "$seg5"}},
    {"id": "final", "type": "concat", "params": {"videos": ["$vid1", "$vid2", "$vid3", "$vid4", "$vid5"]}}
  ],
  "result": "$final"
}
```

For a backend without audio conditioning, remove the music-segment nodes, give each video a 3-second duration and disable generated audio. Replace the final node with `assemble`, using the five clips in order and the full track as `bgm` at volume 0.9. For silent output, concatenate without the music.

For revisions, resubmit the graph with unchanged outputs in `reuse`. To change outfit 3, regenerate only `img3`, `vid3` and `final`. For a movement change alone, reuse its first frame too. Check the entire garment, consistent model, cuts on the beat, final pose and a single continuous music track.
