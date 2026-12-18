---
description: "Generate five looks in one video. Match the model\u2019s stride across cuts in a fixed elevator doorway."
title: "Elevator Outfit Changes \u2014 Native"
summary: "Generate five looks in one video. Match the model\u2019s stride across cuts in a fixed elevator doorway."
category: ["Apparel and underwear", "Womenswear"]
tags: ["Beat-synced cuts", "No narration", "Outfit changes"]
keywords: ["elevator", "fashion", "outfit", "lookbook", "native", "transition", "beat"]
---

# Elevator Outfit Changes — Native

Use one 15-second, 9:16 generation. The open elevator doors frame the same model at full length. Keep the camera fixed, facing straight into the elevator; use warm overhead light against cool metal walls. Use hip-hop or trap with a clear downbeat, no speech, captions or stickers.

Choose a mode with the user. In **single-garment mode** (default), the featured item stays visible in every look; change only layers, accessories, shoes and bags. Keep coats open. In **collection mode**, show different garments on the same model and feature the hero product in the third beat. Ask for the product reference, desired looks and styling direction. The default is five looks; three or four can make difficult transitions easier.

| Time | Look | Cut |
|---|---|---|
| 0–3 s | Casual layers, white sneakers and a canvas tote. Start deep inside the elevator. | Walk toward the lens until the body fills the frame. |
| 3–6 s | Tailored jacket, sunglasses and a work bag. | Match distance, foot position and walking direction on the beat. |
| 6–9 s | Feature the product unobstructed, with a fine necklace and heels. | Accent a hair flick or glance on the downbeat. |
| 9–12 s | Soft cardigan and a small pearl accessory. | Cut behind a hand or garment crossing the lens. |
| 12–15 s | Dark outer layer and a chain bag. | Hold the final pose on the last accent. |

Confirm the mode and shot plan. Use `generate_image` with the product reference to create the opening scene: centered doorway, visible shoes and headroom, the model standing inside the car. Get approval for the frame. Write one video prompt in this order: scene and framing, model/product continuity, timed looks and actions, match cuts, music, then visual constraints. The product reference governs appearance. Call `generate_video` with the approved first frame, 15 seconds and 9:16; request generated audio if the backend supports it. Review the same face, visible garment, matched stride and clean cuts.
