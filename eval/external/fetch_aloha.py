# Converts real ALOHA teleop telemetry (lerobot/aloha_static_coffee, 50 Hz, 14 joints)
# into this repo's episode CSV layout, packed into one gzip file.
# Run: uvx --with pyarrow --with pandas --with huggingface_hub python eval/external/fetch_aloha.py
import gzip, os
import pandas as pd
from huggingface_hub import hf_hub_download

REPO = "lerobot/aloha_static_coffee"
JOINTS = ["waist", "shoulder", "elbow", "forearm_roll", "wrist_angle", "wrist_rotate", "gripper"]
COLS = [f"{s}_{j}" for s in ("left", "right") for j in JOINTS]

path = hf_hub_download(REPO, "data/chunk-000/file-000.parquet", repo_type="dataset")
df = pd.read_parquet(path, columns=["episode_index", "timestamp", "observation.state", "action"])
out = os.path.join(os.path.dirname(__file__), "aloha_static_coffee.csv.gz")
with gzip.open(out, "wt") as f:
    f.write("episode,t," + ",".join("q_" + c for c in COLS) + "," + ",".join("a_" + c for c in COLS) + "\n")
    for ep, t, s, a in zip(df.episode_index, df.timestamp, df["observation.state"], df["action"]):
        f.write(f"{ep},{t:.4f}," + ",".join(f"{v:.5f}" for v in [*s, *a]) + "\n")
print(out, len(df), "rows", df.episode_index.nunique(), "episodes")
