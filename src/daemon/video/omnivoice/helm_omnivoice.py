"""Helm's OmniVoice engine: a film's lines in a cloned voice, best of N takes each.

Written into ~/.helm/tools/omnivoice/ by helmd and run by the `helm-voice` module films import
(docs/DESIGN.md "Corte films", narration voice). It reads one JSON request on stdin:

  {"model": "mlx-community/OmniVoice-bf16", "asr": "mlx-community/whisper-large-v3-turbo",
   "reference": "/…/voices/me/reference.wav", "referenceText": "…", "language": "english",
   "takes": 3, "out": "/tmp/…", "lines": [{"text": "…"}]}

and answers one JSON object on stdout: {"lines": [{"file", "seconds", "take", "score", "takes": [...]}]}.
Progress goes to stderr, one line each, prefixed "helm-voice:".

Each take is scored as the voice lab's narrate.py scores it (without UTMOS): speaker likeness
(ECAPA cosine to the reference), pitch movement up to 4.2 semitones, pace near 3.4 words a
second; a misread word or a pause over 0.6 s between words disqualifies it, and a question that
is not heard as one loses 0.1. The kept take is trimmed and set to -20 LUFS.
"""

import json
import os
import re
import sys
import time

import numpy as np


def log(message):
    print(f"helm-voice: {message}", file=sys.stderr, flush=True)


def words(text):
    return re.sub(r"[^a-z0-9' ]+", " ", text.lower().replace("-", " ")).split()


def wer(ref, hyp):
    """Word error rate of hyp against ref (Levenshtein over words)."""
    r, h = words(ref), words(hyp)
    if not r:
        return 0.0 if not h else 1.0
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        prev, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            cur = min(d[j] + 1, d[j - 1] + 1, prev + (r[i - 1] != h[j - 1]))
            prev, d[j] = d[j], cur
    return d[len(h)] / len(r)


def score(m, text):
    s = m["similarity"] + 0.03 * min(m["f0_std_st"], 4.2) - 0.08 * abs(m["wps"] - 3.4)
    if m["wer"] > 0 or m["max_gap"] > 0.6:
        s -= 1
    if text.rstrip().endswith("?") and not m["asr"].rstrip().endswith("?"):
        s -= 0.1
    return s


def prefetch(model, asr):
    """Download the models (first install): OmniVoice, Whisper and ECAPA, into Hugging Face's cache."""
    from huggingface_hub import snapshot_download

    for repo in (model, asr, "speechbrain/spkrec-ecapa-voxceleb"):
        log(f"downloading {repo}")
        snapshot_download(repo)
    from speechbrain.inference.speaker import EncoderClassifier

    EncoderClassifier.from_hparams("speechbrain/spkrec-ecapa-voxceleb", savedir=ecapa_dir(), run_opts={"device": "cpu"})
    log("models ready")


def ecapa_dir():
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "models", "ecapa")


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--prefetch":
        prefetch(sys.argv[2], sys.argv[3])
        return
    req = json.load(sys.stdin)
    started = time.time()
    import librosa
    import mlx.core as mx
    import mlx_whisper
    import parselmouth
    import pyloudnorm as pyln
    import soundfile as sf
    import torch
    from mlx_audio.tts.models.omnivoice.utils import create_voice_clone_prompt
    from mlx_audio.tts.utils import load_model
    from speechbrain.inference.speaker import EncoderClassifier

    torch.set_num_threads(max(1, (os.cpu_count() or 4) // 2))
    out = req["out"]
    os.makedirs(out, exist_ok=True)
    takes = max(1, int(req.get("takes", 3)))
    asr_model = req.get("asr", "mlx-community/whisper-large-v3-turbo")

    model = load_model(req["model"])
    ref_tokens = create_voice_clone_prompt(
        req["reference"], tokenizer=model.audio_tokenizer, max_duration_s=float(req.get("maxReferenceSeconds", 31))
    )
    ecapa = EncoderClassifier.from_hparams(
        "speechbrain/spkrec-ecapa-voxceleb",
        savedir=ecapa_dir(),
        run_opts={"device": "cpu"},
    )

    def embed(y, sr):
        x = librosa.resample(y, orig_sr=sr, target_sr=16000) if sr != 16000 else y
        with torch.no_grad():
            e = ecapa.encode_batch(torch.tensor(x, dtype=torch.float32)[None]).squeeze().cpu().numpy()
        return e / np.linalg.norm(e)

    ref_y, ref_sr = sf.read(req["reference"], dtype="float32", always_2d=True)
    ref_emb = embed(ref_y.mean(1), ref_sr)
    log(f"loaded OmniVoice and the reference in {time.time() - started:.1f} s")

    def measure(path, y, sr, text):
        r = mlx_whisper.transcribe(path, path_or_hf_repo=asr_model, word_timestamps=True, language="en")
        ws = [w for s in r["segments"] for w in s.get("words", [])]
        asr = r["text"].strip()
        span = (ws[-1]["end"] - ws[0]["start"]) if ws else len(y) / sr
        gaps = [b["start"] - a["end"] for a, b in zip(ws, ws[1:])]
        f0 = parselmouth.Sound(y.astype(np.float64), sr).to_pitch_ac(pitch_floor=60, pitch_ceiling=350)
        f0 = f0.selected_array["frequency"]
        f0 = f0[f0 > 0]
        f0_std = float(np.std(12 * np.log2(f0 / np.median(f0)))) if len(f0) >= 10 else 0.0
        return {
            "similarity": float(embed(y, sr) @ ref_emb),
            "f0_std_st": f0_std,
            "wps": len(words(text)) / max(span, 0.1),
            "wer": wer(text, asr),
            "max_gap": max(gaps, default=0.0),
            "asr": asr,
        }

    meter_cache = {}
    results = []
    for i, line in enumerate(req["lines"]):
        text = line["text"]
        line_started = time.time()
        rows = []
        for t in range(takes):
            mx.random.seed(1000 * t + 7)
            gen = list(
                model.generate(
                    text=text, ref_tokens=ref_tokens, ref_text=req.get("referenceText"), language=req.get("language", "english")
                )
            )
            y = np.concatenate([np.array(g.audio, dtype=np.float32).reshape(-1) for g in gen])
            sr = gen[0].sample_rate
            path = os.path.join(out, f"L{i:03d}_t{t}.wav")
            sf.write(path, y, sr)
            m = measure(path, y, sr, text)
            m["score"] = score(m, text)
            m["take"] = t
            rows.append((m, path, y, sr))
            log(
                f"line {i + 1}/{len(req['lines'])} take {t + 1}/{takes}: likeness {m['similarity']:.3f}, "
                f"misread {m['wer']:.2f}, score {m['score']:.3f}"
            )
        best, _, y, sr = max(rows, key=lambda r: r[0]["score"])
        _, idx = librosa.effects.trim(y, top_db=40)
        a = max(0, idx[0] - int(0.06 * sr))
        b = min(len(y), idx[1] + int(0.12 * sr))
        y = y[a:b].astype(np.float64)
        meter = meter_cache.setdefault(sr, pyln.Meter(sr))
        loud = meter.integrated_loudness(y)
        if np.isfinite(loud):
            y = pyln.normalize.loudness(y, loud, -20.0)
        y = y * min(1.0, 0.89 / max(1e-9, float(np.abs(y).max())))
        final = os.path.join(out, f"L{i:03d}.wav")
        sf.write(final, y.astype(np.float32), sr, subtype="PCM_16")
        seconds = time.time() - line_started
        results.append(
            {
                "text": text,
                "file": final,
                "seconds": round(seconds, 2),
                "take": best["take"],
                "score": round(best["score"], 4),
                "similarity": round(best["similarity"], 4),
                "wer": round(best["wer"], 4),
                "takes": [{k: (round(v, 4) if isinstance(v, float) else v) for k, v in r[0].items()} for r in rows],
            }
        )
        log(f"line {i + 1}/{len(req['lines'])}: kept take {best['take'] + 1} ({seconds:.1f} s)")
    json.dump({"lines": results, "seconds": round(time.time() - started, 2)}, sys.stdout)


if __name__ == "__main__":
    main()
