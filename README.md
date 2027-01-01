# ComfyUI Ref Picker & CharGram (Instagram Extension for TauriTavern / SillyTavern)

Turn your character into a living **Instagram-style feed (`CharGram`)** powered by **Gemma 4** (or any active TauriTavern LLM) + **ComfyUI Qwen-Image-2.1**, with a persistent reference photo library and Lasso/Crop/Resize editor.

## What's New in v2.0.0
- **Fixed the "only changed the hijab / didn't move pose or expression" issue:**
  - **New Scene mode (default):** Omits `vae` on `TextEncodeQwenImage21` (`keep_vision=True`) so Qwen3-VL passes her face & glasses semantically **without** pixel-locking the original pose, background, outfit, or expression.
  - **In-Place Edit mode:** Connects `vae` (`ref_latents`) for strict pixel-locked edits with imperative 4-part edit prompts.
  - **High Detail mode:** Bypasses the 8-step Turbo LoRA (20 steps, CFG 3.5) for sharper facial expressions & glasses.
  - **Expression Quick-Chips:** Pick an exact expression (`Warm Smile`, `Big Laugh`, `Shy Glance`, `Wink`, `Sleepy Calm`, `Excited`, `Looking Away`, `Pouting`, `Surprised`, `Confident`).
  - **Strict age-word stripping** + face & glasses lock.
  - **Reliable LLM calls:** Uses `generateRaw` first so OpenAI-compatible endpoints like Chutes never reject empty `messages: []`.
- **Full Instagram-style UI (`CharGram`):**
  - **Feed:** Stories ring, vertical posts, likes, captions, comments, AI mutual-friend comments, auto replies to your comments, Share-to-Chat.
  - **Profile:** Avatar with Story ring, floating Status Note bubble, editable bio/handle/followers, 3-column grid.
  - **Studio (one unified generator):** Pick 1–3 saved reference photos (Lasso / Crop / Resize), dictate what she posts or let Gemma 4 generate the idea + caption, pick `Post 4:5` / `Square 1:1` / `Story 9:16`, preview the result, and choose **Publish Post**, **Publish Story**, **Send to Chat**, or **Discard** (plus Unpublished Drafts tray).
  - **Autonomous while chatting:** Optional auto-update Status Note and auto-create Stories/Posts every N replies (either saved as Drafts for your approval or auto-published).

## Install / Update in TauriTavern
1. **Extensions → Download Extensions & Assets → Install Extension**:
   ```
   https://github.com/syaheem/comfy-ref-picker
   ```
2. Reload TauriTavern.
3. Open via **wand icon → `Open Instagram (CharGram)`** or **Extensions → `ComfyUI Ref Picker & IG`**.
