# Speaking a message

An optional microphone beside Send. You speak, the computer Uptelier runs on writes it down, and the text appears in the message field for you to check. It is never sent by itself.

The recording goes to that computer and nowhere else, and is not kept.

- [Setting it up](#setting-it-up)
- [Where the microphone is](#where-the-microphone-is)
- [Which model](#which-model)
- [Is the computer fast enough?](#is-the-computer-fast-enough)
- [Names it should know](#names-it-should-know)
- [Without a download](#without-a-download)
- [How the models were tested](#how-the-models-were-tested)
- [Testing it on a computer](#testing-it-on-a-computer)

## Setting it up

1. Open **Settings**, then **Speaking**.
2. Not sure which model? Tap **Check this computer** ([more](#is-the-computer-fast-enough)).
3. Choose a model and tap **Download**. It is tried with a test sentence, and Settings then says how fast it is on your computer.
4. Open an agent. The microphone is beside **Send**. Tap it, speak, tap **Done**. **Cancel** throws the recording away.

The browser asks once whether Uptelier may use the microphone. It only does so at the https address (see [Setup](setup.md)), or at `localhost` on the computer itself. An app on an iPhone's home screen asks again each time it is started.

A recording ends by itself after five minutes, or when the phone locks or you switch to another app. What you said until then is written down.

Nothing is downloaded until you ask for it. The models are kept in `~/.uptelier/speech`, and **Remove** deletes them. While nobody has spoken for ten minutes, the model takes no memory. `UPTELIER_SPEECH=0` in `.env` takes the whole feature away.

## Where the microphone is

- Beside **Send**, when an agent is in the terminal. Not for a shell: a sentence there would be a command.
- In **Ask**, beside its Send. Close it while you speak and the text goes into the draft for that file.
- Beside the name of a terminal and what it is for, and the name of a new one. **Save**, or the button that starts the terminal, waits until what you said is written.

Fields where every character counts, or that are secret, have none: folders, macros, sign-in codes, passwords, and the searches.

## Which model

| | Parakeet v3 | Canary | Moonshine Base | Whisper Turbo |
|---|---|---|---|---|
| Download | 672 MB | 207 MB | 141 MB | 1.0 GB |
| Memory while in use | 1.5 GB | 0.8 GB | 0.6 GB | 2.2 GB |
| Words wrong of 100 | 7.5 | 8.7 | 13.4 | 10.1 |
| Languages | English and 24 other European ones | English | English | 99 |
| Takes [names](#names-it-should-know) | yes | no | no | no |
| License | CC-BY-4.0 (NVIDIA) | CC-BY-4.0 (NVIDIA) | MIT (Moonshine AI) | MIT (OpenAI) |

A model can be chosen on a computer that has the memory it needs and 3 GB more for everything else, and enough free disk space. Settings says what is missing. Several can be downloaded, and you can change between them at any time.

## Is the computer fast enough?

**Check this computer** downloads the engine and a very small model (55 MB), measures for a few seconds how fast it is, and deletes the small model again. From that, Settings estimates how fast each model would be. An estimate can be off by half. Once a model is downloaded its real speed is measured and shown instead.

**Recommended** is the model with the fewest mistakes that fits in the memory and on the disk and is at least one and a half times as fast as you speak. A slower one can still be downloaded.

## Names it should know

With Parakeet you can give a list of names in Settings, one on each line: project names, parts, people. The name of the open terminal's project is always on it, and so are a few that come up here (KiCad, Vivado, Tailscale and so on). It leans towards them when what it hears is close.

## Without a download

The dictation your device has works in the message field as in any other: the microphone on the keyboard of an iPhone or Android phone, Dictation on a Mac, Windows key + H on Windows. How well it knows technical words, and where the recording goes, depends on the device.

Uptelier doesn't use the browser's own speech recognition: an app on an iPhone's home screen has none, and in some browsers the recording goes to the browser's maker.

## How the models were tested

200 recordings of people, 25 minutes, all with a transcript made by hand. 50 each of:

- **Read:** audiobooks, 32 readers (LibriSpeech, test-other)
- **Accents:** conversations of speakers from Ghana, India, Indonesia, Ireland, Kenya, Latin America, Nigeria, Romania, Spain, the United States and Vietnam (EdAcc)
- **Meetings:** people talking over a design task, with headsets (AMI)
- **Noise:** recordings of the first two kinds with real noise mixed in, at 5 and 10 dB (VoiceBank-DEMAND)

Words wrong of 100 (left out, put in or mistaken), after both texts were brought to one spelling:

| Model | All | Read | Accents | Meetings | Noise | Speed | Memory |
|---|---|---|---|---|---|---|---|
| Parakeet v2 (English only) | 7.1 | 3.3 | 12.7 | 9.0 | 4.0 | 10× | 1.4 GB |
| Parakeet unified (English only) | 7.5 | 3.5 | 15.0 | 8.3 | 3.7 | 10× | 1.4 GB |
| **Parakeet v3** | 7.5 | 4.1 | 10.3 | 12.4 | 4.7 | 11× | 1.4 GB |
| **Canary 180M Flash** | 8.7 | 4.6 | 13.2 | 12.5 | 5.6 | 6× | 0.8 GB |
| **Whisper Turbo** | 10.1 | 3.3 | 17.4 | 16.8 | 4.9 | 5× (four threads) | 2.1 GB |
| SenseVoice Small | 11.5 | 6.5 | 17.8 | 13.8 | 8.6 | 20× | 0.6 GB |
| **Moonshine Base v2** | 13.4 | 7.2 | 22.5 | 13.8 | 10.4 | 24× | 0.5 GB |
| Whisper Small (English) | 13.9 | 7.6 | 19.2 | 22.6 | 8.6 | 3× | 1.6 GB |
| Whisper Base (English) | 15.2 | 9.9 | 21.1 | 19.9 | 11.2 | 8× | 0.9 GB |
| Moonshine Tiny v2 | 20.3 | 11.2 | 32.8 | 22.4 | 15.8 | 40× | 0.4 GB |

Speed is how much faster than speech, with two threads of a cloud server's processor. The first three are too close together to tell apart with this many recordings; v3 is the one offered because it knows the most languages. The step from there to Moonshine is a real one.

Listening for [names](#names-it-should-know) as well changes nothing for ordinary speech (7.3), and makes Parakeet take about three times as long: still faster than you speak.

What these recordings don't have is people talking about code. Say how it does with yours.

## Testing it on a computer

```bash
node scripts/speech-check.js
```

Downloads the engine and the smallest model (200 MB with the check's), and lets it write down recordings whose words are known: a short one, a long one, one of telephone quality, one that has to be cut in pieces, and silence. It ends with an error if more than 5 words of 100 are wrong, if it is too slow, or if it hears words in the silence. `--model=parakeet-v3` tests another one, `--model=all` every one (2 GB). The downloads stay in `~/.cache/uptelier-speech-check`; the models you use are not touched.

The *Speech* workflow runs it on Linux, macOS and Windows for a pull request that changes this code, or when started by hand.
