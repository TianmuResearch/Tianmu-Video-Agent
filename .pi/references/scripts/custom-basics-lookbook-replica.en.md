---
description: "Style the same garment three ways in a 15-second lookbook. A spoken hook leads into three outfit changes on the beat."
title: "One Staple, Three Looks"
summary: "Style the same garment three ways in a 15-second lookbook. A spoken hook leads into three outfit changes on the beat."
category: ["Apparel and underwear", "Womenswear"]
tags: ["Outfit changes", "Narration", "One garment"]
keywords: ["lookbook", "styling", "outfit", "T-shirt", "shirt", "hoodie", "voiceover"]
---

# One Staple, Three Looks

Use a single native multi-shot generation. Start with the product photo and agree on the model, three styling choices and tone of voice. Ask for only one or two missing details at a time. Use the image as the authority on the garment’s cut, color and details.

| Time | Camera and action | Example narration |
|---|---|---|
| 0–3 s | Against a gray studio backdrop, hold the item on a hanger. Cut from the title to an upward gesture and a confident folded-arm pose. | “Own one? Wonder how to style it? Watch this.” |
| 3–7 s | Tilt up from wide-leg trousers, then pull back to reveal the relaxed outfit. Hands in pockets. | “For an easy day, go wide-leg.” |
| 7–11 s | Close-up of a hat or sunglasses. Cut on the kick to the full outfit. | “Want a sharper look? Start with the shades.” |
| 11–15 s | Show a layering detail, pull back, and hold or fade on the last pose. | “For something different, try overalls.” |

Rewrite the lines for the actual product, audience and requested language. Deliver one short, playful line per cut. Show a mood or occasion for each look. Options include tailored trousers for work, denim and an open shirt, or an all-white outfit. Finish on the last look without a hard sell.

Use a centered composition, soft even light, muted accent colors and a seamless gray wall. Alternate detail and full-length shots, roughly 1.5–2 seconds each. Keep gestures small. Use clean cuts on a funk or disco drumbeat, with extra weight on a hat adjustment or outfit change. Avoid glitch transitions.

1. Present the four beats, narration, sound cues and complete prompt for approval.
2. Use `generate_image` with the product reference to stage the model holding the hanger. Confirm the first frame.
3. Pass that frame to `generate_video` once: 15 seconds, 9:16, 720p where supported. Give each beat one camera move and one action. Keep the same garment in all three looks.
4. Review the outfit changes, music and product fidelity. Confirm any request for additional looks or a longer runtime.
