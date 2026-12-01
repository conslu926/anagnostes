# Recording your own voice for cloning

The expressive engine (Qwen3-TTS) copies the reference clip's timbre **and** its delivery,
microphone and room. So a clean, calm recording matters more than an expensive microphone.

## The method: iPhone + Voice Memos (recommended)

Why not the PC headset: headset microphones are tuned for calls. Many apply noise suppression
and record only a narrow, telephone-like frequency range (Bluetooth headsets especially), and
the clone inherits that boxy sound. Recording at the PC also puts you next to its fans. A
recent iPhone's built-in microphone, in a quiet room, at the right distance, is cleaner.
GarageBand works too but adds nothing for a single spoken take; Voice Memos is simpler.

### Before you record (5 minutes)
1. **Pick the room.** Choose the smallest, softest room you have: a walk-in closet among
   clothes is ideal, or a bedroom with curtains drawn. Avoid kitchens, bathrooms and bare
   rooms, which echo.
2. **Silence the room.** Turn off fans, air conditioning, heaters, the TV, and anything
   humming nearby. Close windows. Record away from the gaming PC, or switch it off.
3. **Set Voice Memos to lossless.** On the iPhone, open **Settings → Apps → Voice Memos →
   Audio Quality** and choose **Lossless**. (On older iOS versions it is **Settings → Voice
   Memos → Audio Quality**.)
4. **Stop interruptions.** Turn on **Do Not Disturb** or **Airplane Mode**, so no
   notification sound or buzz lands in the take.
5. **Place the phone.** Stand it on a stack of books or a stand at mouth height, about one
   hand-span (20 to 25 cm) from your mouth, with the bottom edge (the microphone) pointing
   towards you and slightly to one side, so your breath does not hit it directly. Do not hold
   it: hands make handling noise.
6. **Put the script somewhere else.** Open this page on the PC screen or print it. Do not read
   from the phone you are recording with.
7. **Warm up.** Have some water, then read the script aloud once without recording.

### Record (3 minutes)
8. Open **Voice Memos** and tap the red **record** button.
9. **Stay silent for 3 seconds.** (This lets the software learn the room's background sound.)
10. **Read the script** at audiobook pace: calm, steady, unhurried, the way you want the
    narrator to sound. Speak a little more slowly than in conversation. Do not perform the
    dialogue with big character voices; a light touch is best.
11. If you stumble badly, stop, delete the take, and start again. A small slip is fine.
12. **Stay silent for 3 seconds** at the end, then tap **stop**.

### Check the take (2 minutes)
13. Play it back with earphones. Re-record if you hear: a hum or hiss, a fan, traffic,
    clicks or mouth noise, crackling on loud words (move the phone a little further away), or
    a hollow, echoey sound (find a softer room).
14. Tap the recording's title and **rename** it to a short name: this becomes the voice's
    name in Anagnostes (for example your first name, or `me`).

### Send it to the PC (2 minutes)
15. In Voice Memos, tap the recording, then **⋯ (More) → Share → Mail**, and email it to
    yourself. (If Mail offers **Mail Drop** because the file is large, accept it.)
16. On the PC, open the email, download the `.m4a` attachment, and move it into
    `C:\Users\const\Documents\Anagnostes\voices\reference\`
17. Tell Claude Code it is there. It will check the recording (noise, echo, clipping, amount
    of speech), report any problems, cut the best 10 to 30 seconds, transcribe it, and render
    the bake-off passage in your cloned voice so you can judge it.

### If you must use the PC instead
Use a **wired USB** headset or microphone (not Bluetooth). Open **Settings → System → Sound →**
your microphone **→** turn off **Audio enhancements** / **Voice Focus** / noise suppression if
listed, and set **Input volume** around 70. Record with the built-in **Sound Recorder** app
(Start menu → "Sound Recorder"), following steps 1, 2, 5 to 13 above, with the microphone a
hand-span from your mouth and to one side. The recording is saved under
`Documents\Sound recordings`; move it into `voices\reference\`.

---

## Script to read (about 2½ minutes)

> **The Keeper's Daughter**
>
> When the storm finally passed, Margaret climbed the hundred and twelve steps to the lamp
> room and looked out over the harbour. The sea was grey and tired, as if it, too, had been
> awake all night.
>
> Below her, the fishing boats were already coming back: the *Rosalind* first, then the *Two
> Brothers*, and last of all, limping on one engine, the little *Kittiwake*.
>
> "You'll catch your death up there," her father called from the doorway. "Come down and
> have some tea."
>
> "In a minute," she said. "I want to count them."
>
> He laughed, because she always counted them, and because the number was always the same.
> Seven boats went out; seven boats came home. In forty years, he told her, the harbour had
> lost only two, and both of those on a night far worse than this one.
>
> She thought about that as she came down the stairs. It is strange, she reflected, how a
> place can be both dangerous and safe at once: how the same water that feeds a village can,
> on the wrong evening, take back everything it has given. Perhaps that was why the old
> people spoke of the sea the way they spoke of the weather, or of God: respectfully, a
> little warily, and never for very long.
>
> In the kitchen, the kettle was singing. Her father had laid out two cups, the brown
> teapot, and a plate of the oat biscuits her mother used to make on Sundays.
>
> "Well?" he asked. "How many?"
>
> "Seven," said Margaret, and sat down. "All of them."
>
> Outside, the wind dropped to a whisper, and for the first time in three days, the house
> was quiet.

---

## Optional second take: your dialogue voice

The clone copies the delivery of the 10 to 30 seconds it learns from, so keep **take 1**
(above) as plain narration, with the dialogue read lightly. If you want quoted speech in
books read with a little more character, record a **second, separate take** of the lines
below, doing the slightly different voice you use for dialogue. Keep it natural: a shift
in energy and colour, not a cartoon. Follow the same steps (quiet room, 3 seconds of
silence at each end), and name it after the first take with `_dialogue` added, for example
`me_dialogue`.

> "You'll catch your death up there. Come down and have some tea."
>
> "In a minute. I want to count them."
>
> "Well? How many?"
>
> "Seven. All of them."
>
> "Did you see the Kittiwake? She was limping like an old dog, but she made it."
>
> "Of course she made it. Tom Harper has never lost a boat in his life, and he isn't going
> to start tonight."
>
> "Will you stop fussing and sit down? The tea's going cold, and I'm not making another pot."
>
> "Listen. Can you hear that? Nothing. Nothing at all. I'd almost forgotten what quiet
> sounds like."
>
> "Tomorrow, then. We'll mend the nets tomorrow, when the light's better."

---

## Other people's voices (clips you find)
- One speaker only, talking continuously for at least 30 seconds.
- No music, sound effects, laughter or audience noise.
- Recorded close to the microphone, indoors: no echo, wind, or hum.
- Calm, steady reading or narration; the model copies delivery as well as timbre.
- Highest quality available; avoid phone calls and heavily compressed video.
- Steady background hiss is cleaned automatically (strength 0.9 when the voice is less than
  35 dB above the noise); music and echo cannot be removed.

Output in any cloned voice is for personal listening only.
