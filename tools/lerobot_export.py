# Export episodes from a LeRobot v3 dataset on the Hugging Face Hub as a Harness Triage batch
# (batch.json + one CSV per episode). Teleop datasets have no policy/human split, so every row is
# marked "policy", and camera timestamps are omitted (LeRobot stores frames already aligned).
# uvx --with pyarrow --with pandas --with huggingface_hub python tools/lerobot_export.py lerobot/aloha_static_coffee --episodes 0:5 --out batch/
import argparse, json, os, re
import pandas as pd
from huggingface_hub import snapshot_download

ap = argparse.ArgumentParser()
ap.add_argument("repo")
ap.add_argument("--episodes", default="0:10", help="python slice over episode indices, e.g. 0:5")
ap.add_argument("--out", default="batch")
ap.add_argument("--outcome", choices=["success", "failure"], help="set when the dataset is known to hold only successful (or failed) demos")
a = ap.parse_args()

root = snapshot_download(a.repo, repo_type="dataset", allow_patterns=["meta/info.json", "data/*"])
info = json.load(open(os.path.join(root, "meta/info.json")))
if not info.get("codebase_version", "").startswith("v3"):
    raise SystemExit(f"only LeRobot v3 datasets are supported (got {info.get('codebase_version')})")
names = info["features"]["observation.state"]["names"]
names = names["motors"] if isinstance(names, dict) else names
names = [re.sub(r"[^a-z0-9_]", "_", n.lower()) for n in names]
has_action = "action" in info["features"]

frames = []
for dirpath, _, files in os.walk(os.path.join(root, "data")):
    frames += [pd.read_parquet(os.path.join(dirpath, f)) for f in sorted(files) if f.endswith(".parquet")]
df = pd.concat(frames)
lo, hi = (int(x) if x else None for x in a.episodes.split(":"))
keep = sorted(df.episode_index.unique())[slice(lo, hi)]

os.makedirs(a.out, exist_ok=True)
head = ["t", "source"] + [f"q_{n}" for n in names] + ([f"a_{n}" for n in names] if has_action else [])
batch = {"batch_id": f"{a.repo.replace('/', '__')}-{a.episodes.replace(':', '-')}", "team": "Harness Data Ops",
         "rig": a.repo, "episodes": []}
for ep in keep:
    e = df[df.episode_index == ep].sort_values("frame_index")
    eid = f"ep_{int(ep):04d}"
    with open(os.path.join(a.out, f"{eid}.csv"), "w") as f:
        f.write(",".join(head) + "\n")
        acts = e["action"] if has_action else [[]] * len(e)
        for t, s, act in zip(e.timestamp, e["observation.state"], acts):
            f.write(f"{t:.4f},policy," + ",".join(f"{v:.5f}" for v in [*s, *act]) + "\n")
    # LeRobot has no per-episode outcome field; unless --outcome is given it stays unset and the label check flags it
    batch["episodes"].append({"id": eid, "file": f"{eid}.csv", "task": None, "model": "teleop", "outcome": a.outcome, "interventions": []})
json.dump(batch, open(os.path.join(a.out, "batch.json"), "w"), indent=1)
print(f"wrote {len(keep)} episodes to {a.out}")
