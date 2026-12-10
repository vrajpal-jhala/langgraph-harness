# SGLang Deployment

If you're running your own LLM backend instead of OpenRouter, SGLang works well for serving Qwen3.6 models for langgraph-harness's workflows — this doc covers standing it up as a Docker Compose stack with Prometheus and Grafana monitoring, plus the launch-flag and quantization gotchas we hit battle-testing this exact model family. If other services share the same SGLang instance, a restart or model change affects them too. Unlike langgraph-harness itself, there's no CI-triggered deploy here — config changes are applied manually by whoever has access (see [Accounts and access](#accounts-and-access)).

## Source of truth

The stack's config is kept next to this doc, in [`docs/sglang/`](https://github.com/vrajpal-jhala/langgraph-harness/tree/main/docs/sglang):

| File                                                                                                        | Copied to                           |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| [`compose.yaml`](https://github.com/vrajpal-jhala/langgraph-harness/blob/main/docs/sglang/compose.yaml)     | `/opt/sglang/docker/compose.yaml`   |
| [`prometheus.yml`](https://github.com/vrajpal-jhala/langgraph-harness/blob/main/docs/sglang/prometheus.yml) | `/opt/sglang/docker/prometheus.yml` |
| [`grafana/`](https://github.com/vrajpal-jhala/langgraph-harness/tree/main/docs/sglang/grafana/)             | `/opt/sglang/docker/grafana/`       |

These are reference copies, not part of langgraph-harness's stack — `update.sh` and CI never touch them. Change the repo copy first, get it reviewed alongside any doc change it needs, then copy it to the server (see [Applying a config change](#applying-a-config-change)). Nothing syncs them automatically — a change made directly on the server and not brought back here is lost the next time someone applies the repo version over it.

The config is tuned for **our** hardware, model and SGLang version. The [settings table](#settings-and-why-each-exists) marks which of those each setting depends on, so a move to different GPUs, a new model or an SGLang upgrade knows what to re-check rather than carrying everything forward unexamined.

## Server layout

Everything lives under the `sglang` service account's home directory:

```
/opt/sglang/                    # sglang's home
├── docker/
│   ├── compose.yaml            # copy of docs/sglang/compose.yaml
│   ├── prometheus.yml          # copy of docs/sglang/prometheus.yml
│   ├── grafana/                # copy of docs/sglang/grafana/ (data source + dashboards)
│   └── .env                    # LAN_IP, GRAFANA_ADMIN_PASSWORD, SGLANG_UID / SGLANG_GID
├── hf-cache/
│   └── hub/                    # Hugging Face model cache (mounted at /root/.cache/huggingface)
│       ├── models--QuantTrio--Qwen3.6-35B-A3B-AWQ/     # production
│       └── models--cyankiwi--Qwen3.6-27B-AWQ-INT4/     # quality-comparison
├── sglang-cache/               # SGLang's own runtime cache (mounted at /root/.cache/sglang)
├── test_tool_calling.sh
└── benchmark.sh
```

Prometheus's data is **not** under `/opt/sglang` — it's in a Docker named volume (`prometheus-data`), see [Monitoring](#monitoring).

Don't add a bare-metal Python venv under `/opt/sglang`. We used one (`sglang-env/`) during initial evaluation to debug several kernel/CUDA-toolkit issues (see [Known issues](#known-issues-and-history)), then removed it once the Docker stack was confirmed working end-to-end — if you find yourself reaching for one again, treat it as a fresh evaluation artifact, not something to merge back into the production path.

`hf-cache/hub` is the **only** place model weights live. Every model download lands here via `HF_HOME`/`--local-dir`; never `rm -rf` a model directory without confirming nothing currently references it (check `docker compose ps` and the `--model-path` in `compose.yaml` first).

## Accounts and access

**`sglang`** — the account that owns everything under `/opt/sglang` and runs the Docker Compose stack.

- Created as a system account: `useradd -r -s /usr/sbin/nologin -d /opt/sglang -M sglang`.
- `nologin` shell is fine here, **unlike langgraph-harness's `harness-deploy`** — there is no forced-command SSH mechanism triggering deploys on this account, so there's no risk of `nologin` swallowing a forced command the way it would break langgraph-harness's CI path. If an automated deploy/update mechanism is ever added for SGLang (e.g. a CI job that applies `docs/sglang/` from this repo), revisit this the same way langgraph-harness's doc flags — a real shell would become necessary at that point.
- Password locked, no interactive login.
- Member of the `docker` group (`usermod -aG docker sglang`) — required to run `docker compose`. Group membership changes require a fresh login/session to take effect; mid-session, use `sg docker -c "..."` as a workaround.
- Owns `/opt/sglang` recursively (`chown -R sglang:sglang /opt/sglang`) — unlike langgraph-harness's `.harness/app`, there's no root-owned data directory carve-out here; everything under `/opt/sglang` is safe to `chown` to `sglang` freely. Keep it that way: anything that needs a different owner (like Prometheus's data, which must be owned by UID `65534`) goes in a named volume, not a bind mount under `/opt/sglang`.

**No separate admin group exists yet**, unlike langgraph-harness's `harness` group — though the setup is simpler here to begin with, since there's no root-owned data directory forcing a distinction between the service account's own primary group and a separate shared-access group the way langgraph-harness's `.harness/app` does. Admins needing routine access are added directly to the `sglang` account's own primary group (`usermod -aG sglang <user>`), then run commands as `sudo -u sglang <command>` for anything needing the service account's identity specifically (starting/stopping the stack, editing `compose.yaml`).

Group write access is deliberately split by risk, mirroring how langgraph-harness routes `.harness/postgres`/`.harness/redis` through `docker exec` rather than direct group access:

- **`hf-cache/`** — `g+rwX` and setgid granted to the `sglang` group (`chmod -R g+rwX hf-cache && chmod g+s hf-cache hf-cache/hub`). Low-stakes: worst case is a wasted download or a model needing a re-pull. Admins in the group can `hf download` directly, no `sudo -u sglang` needed. The setgid bit matters going forward, not just now — without it, files admins create default to their own primary group, silently reintroducing the ownership drift this setup was built to avoid.
- **`docker/`** — **not** group-writable. `compose.yaml`, `prometheus.yml` and `.env` control what's actually running in production; editing them always goes through `sudo -u sglang`, deliberately keeping a small step of friction in front of the one thing where a casual mistake has real consequences.

## Docker Compose stack

| Service               | Image                                    | Purpose                                                                    |
| --------------------- | ---------------------------------------- | -------------------------------------------------------------------------- |
| `sglang`              | `lmsysorg/sglang:v1.0.0`                 | Model server, OpenAI-compatible API and Prometheus metrics, port `30000`   |
| `nvidia-gpu-exporter` | `utkuozdemir/nvidia_gpu_exporter:1.19.0` | Per-GPU memory, utilisation, temperature and power, read from `nvidia-smi` |
| `prometheus`          | `prom/prometheus:v3.16.0`                | Scrapes the two above every 15s, keeps 30 days, no published port          |
| `grafana`             | `grafana/grafana:13.3.2`                 | Dashboards over Prometheus's data, port `3000` on `LAN_IP`                 |

All images are pinned to exact versions, not `:latest` — an upgrade should be a deliberate, tested change (new FlashInfer/CUDA-toolkit combinations have been the source of most issues here; see below), not something that silently drifts on a routine restart.

### Settings, and why each exists

Every one of these was arrived at through direct debugging on our own hardware or an explicit decision, not copied from a generic example — removing any of them will very likely reintroduce a specific, already-diagnosed failure. **Depends on** says when to re-check a setting:

- **Hardware** — two RTX 4090s (Ada Lovelace, SM89), no NVLink or P2P. Re-check on different GPUs.
- **Model** — Qwen3.6's hybrid architecture (linear-attention/GDN layers plus a minority of full-attention layers). Re-check on a different model family, including Qwen4.
- **SGLang version** — a workaround for a bug in a specific release. Re-test after every SGLang upgrade, and drop it once it's no longer needed.
- **Decision** — a deliberate trade-off, independent of the above.

| Setting                                                                | Depends on     | Why it's there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--tp-size 2`, GPU `count: 2`                                          | Hardware       | Splits the model across both GPUs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--dtype float16`                                                      | Hardware       | Qwen3.6-35B-A3B-AWQ's Marlin kernel needs FP16, not the model's native BF16, on Ada Lovelace (SM89) hardware — confirmed directly from SGLang's own runtime warning ("Marlin kernel with bf16 on GPUs before SM90").                                                                                                                                                                                                                                                                                                                                                                             |
| `SGLANG_MAMBA_CONV_DTYPE=float16`                                      | Model          | Without this, the Mamba/GDN convolution state cache defaults to BF16 regardless of the flag above, colliding with the FP16 compute path and crashing with `Index put requires the source and destination dtypes match`. Both this **and** `--dtype float16` are required together — one alone is not a complete fix.                                                                                                                                                                                                                                                                             |
| `--mamba-full-memory-ratio 0.9`                                        | Model          | Without an explicit value, the Mamba/KV cache memory split can size the Mamba pool down to zero usable request slots (`max_num_reqs=0`) — this happened with the official FP8 release specifically, where the larger weight footprint left too little total budget.                                                                                                                                                                                                                                                                                                                              |
| `--mem-fraction-static 0.80`                                           | Hardware       | Caps the total fraction of GPU memory SGLang claims upfront for its static pools (weights + Mamba/KV cache), leaving explicit headroom rather than relying on auto-sizing — added alongside the ratio flag above as a second lever on the same memory-budget problem.                                                                                                                                                                                                                                                                                                                            |
| `--context-length 262144`                                              | Model          | Matches the model's native context; cheap to run at full size for this architecture specifically, since only 10 of 40 layers use traditional context-scaling KV cache (the rest are linear-attention/GDN layers with ~fixed memory cost regardless of context length).                                                                                                                                                                                                                                                                                                                           |
| `--reasoning-parser qwen3` / `--tool-call-parser qwen3_coder`          | Model          | Required for correct tool-calling — without an explicit parser, tool calls silently fall through as plain text rather than a structured response.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `--disable-custom-all-reduce`                                          | Hardware       | Needed on any multi-GPU setup without NVLink — ours was two RTX 4090s on separate PCIe host bridges (`NODE` in `nvidia-smi topo`). Custom all-reduce fails against that topology; this flag accepts the slower fallback path rather than erroring. **Real root cause**: NVIDIA disables true peer-to-peer on GeForce cards at the driver level, confirmed by NVIDIA's own engineering team — not fixable via BIOS/motherboard settings, only by patching the driver itself (a real, demonstrated-elsewhere option, but not one we've attempted — see [Known issues](#known-issues-and-history)). |
| `--cuda-graph-backend-prefill=disabled`                                | SGLang version | Sidesteps a CUB library version-mismatch bug (`BlockAdjacentDifference` API changed between CUB releases) that otherwise fails prefill CUDA graph compilation. Costs some prefill throughput; decode graphs remain enabled. Diagnosed on `v0.5.22` and carried into `v1.0.0` without re-testing — worth removing once to see if it's still needed.                                                                                                                                                                                                                                               |
| `--allow-auto-truncate`                                                | Decision       | Added after a large summarization request exceeded the input length limit and errored outright. This flag truncates oversized input silently instead of rejecting the request — no signal is returned indicating truncation occurred. Worth a deliberate decision rather than a default: silent truncation trades a clear error for possibly-incomplete input reaching the model.                                                                                                                                                                                                                |
| `--enable-metrics`, `--tokenizer-metrics-allowed-custom-labels client` | Decision       | Serves Prometheus metrics at `:30000/metrics` and lets clients tag their requests by caller. See [Monitoring](#monitoring).                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ports: "30000:30000"` (all interfaces)                                | Decision       | The API is published on every interface so other hosts can call it. Keep the host on a private network: Docker's published ports bypass UFW, and SGLang has no API key set, so anything that can reach the host can call it (and read `/metrics`).                                                                                                                                                                                                                                                                                                                                               |
| `ulimits` (`memlock: -1`, 64 MB `stack`), `ipc: host`                  | Hardware       | From upstream SGLang's example compose file. `ipc: host` gives the two tensor-parallel worker processes shared memory to talk through; `memlock` lets them pin host memory for GPU transfers.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True`                     | Decision       | Lets PyTorch's CUDA allocator grow memory segments instead of allocating fixed blocks, which reduces fragmentation. The original reason for adding it here wasn't recorded.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `healthcheck` on `/health`, `restart: always`                          | Decision       | Compose marks the container unhealthy when the API stops answering, and restarts it if the process exits.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

Three commented-out flags (`--log-level debug`, `--log-requests`, `--log-requests-level 3`) sit inactive at the end of `command:` — kept in place as a ready-to-enable debugging toggle rather than removed, useful if a future incident needs verbose per-request logging without re-deriving the flag names from scratch. New flags go **above** them: `command:` is a multi-line YAML value, and a `#` comment line ends it, so anything after the comments is silently dropped or fails to parse.

`.env` in `docker/` holds `LAN_IP` and `GRAFANA_ADMIN_PASSWORD` (see [Monitoring](#monitoring)) and `SGLANG_UID`/`SGLANG_GID`. The UID/GID pair is **currently unused** in the live `compose.yaml`. An earlier attempt to run the container as the `sglang` account's non-root UID failed (`lmsysorg/sglang` expects to run as root internally — confirmed via `docker compose run --user root ... id`, which returned `uid=0`), so the container currently runs as its image default (root inside the container). The isolation boundary is enforced at the container level instead, not via UID matching on the host mount.

## Monitoring

Prometheus and Grafana run inside this stack, not langgraph-harness's, so SGLang's monitoring keeps working whether or not langgraph-harness's stack is up, and covers any other clients sharing the instance.

- **What's scraped:** SGLang's own `/metrics` (request, token, latency, queue and KV cache metrics, all prefixed `sglang:`), the GPU exporter, and Prometheus itself — see [`prometheus.yml`](https://github.com/vrajpal-jhala/langgraph-harness/blob/main/docs/sglang/prometheus.yml).
- **Retention:** 30 days, capped at 2 GB, whichever is hit first. Expected use is well under 1 GB of disk and roughly 150–250 MB of memory for Prometheus and the exporter together.
- **Where it's reachable:** Prometheus publishes no port. Only the containers in this stack reach it, over the stack's own Docker network (Grafana at `http://prometheus:9090`), so it needs no login of its own. To query it directly, sign in to Grafana as `admin` and use **Explore**, or from the server: `docker compose exec prometheus wget -qO- 'localhost:9090/api/v1/query?query=up'`.

- **Storage:** Docker named volumes (`prometheus-data` and `grafana-data`, which `docker volume ls` shows with Compose's `docker_` project prefix, under `/var/lib/docker/volumes/`), not directories under `/opt/sglang`. The images run as non-root users (`nobody`/UID `65534` for Prometheus, UID `472` for Grafana); a bind-mounted directory would be auto-created as root and the service would fail to start, and fixing it with a `chown` would break the "everything under `/opt/sglang` is owned by `sglang`" rule above. A named volume inherits the right ownership from the image. Unlike the HF cache, neither is large (Prometheus is capped at 2 GB, Grafana holds about 50 MB of sessions and users) or costly to lose (graph history, nothing else), so the default location is fine unless `/var/lib/docker`'s disk is short on space. `docker compose down -v` deletes both.

### Grafana

Open `http://<LAN_IP>:3000` from your local network; `LAN_IP` is the server's private LAN address, set in `docker/.env`. Don't put it behind a reverse proxy or expose it to the internet. Anyone on that network can view the dashboards without logging in (Grafana's anonymous `Viewer` role). That's deliberate: the data is metrics only (counts, latencies, `client` names; no prompts or outputs). Signing in as `admin` with `GRAFANA_ADMIN_PASSWORD` from `docker/.env` is needed for Explore and for Grafana's own settings. Grafana reads `GRAFANA_ADMIN_PASSWORD` only on its first start, when it creates its database; after that, editing `.env` changes nothing. To change the password, set it in Grafana and keep `.env` in step: `docker compose exec -T grafana grafana cli admin reset-admin-password "$NEW"`, then update `.env`.

The port is bound to `LAN_IP` only. Never publish it on `0.0.0.0`: Docker's published ports bypass UFW, so binding to a specific address is the only thing keeping it off other interfaces. Both variables use `${VAR:?}`, so a missing value fails `docker compose` instead of binding to every interface or starting with Grafana's default `admin` password. Grafana's usage reporting and update checks are turned off.

The data source and dashboards are provisioned from files in [`grafana/`](https://github.com/vrajpal-jhala/langgraph-harness/tree/main/docs/sglang/grafana/), so they're version-controlled like the rest of the stack and can't be saved from the UI:

| Dashboard                                          | Source                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **SGLang** (the home page)                         | [`sglang.json`](https://github.com/vrajpal-jhala/langgraph-harness/blob/main/docs/sglang/grafana/dashboards/sglang.json), written for this deployment against `v1.0.0`'s metric names: status, load by client, latency percentiles, queue and cache pressure. Unlabelled requests show as `others`. |
| **Nvidia GPU Overview** and **Nvidia GPU Metrics** | Vendored unchanged from the GPU exporter's [`docs/grafana/`](https://github.com/utkuozdemir/nvidia_gpu_exporter/tree/v1.19.0/docs/grafana) at `v1.19.0`, the same version as the exporter. Linked from the SGLang dashboard's **GPUs** menu.                                                        |

SGLang ships its own dashboard in `examples/monitoring/`, but as of `v1.0.0` it still queries the old `sglang_` metric names rather than `sglang:`, so every panel would be empty.

To change a dashboard: edit it in Grafana as `admin` (it can't be saved, but the changes stay on screen), use **Export → Export as JSON**, replace the file in `docs/sglang/grafana/dashboards/`, and apply it like any other config change. Grafana rereads the dashboards folder by itself; a change under `provisioning/` needs `docker compose restart grafana`.

### Metrics worth knowing

SGLang `v1.0.0` exposes over 100 `sglang:` metrics (`curl -s localhost:30000/metrics | grep -o '^sglang:[a-z0-9_]*' | sort -u` lists them); many are for features this deployment doesn't use (data-parallel attention, speculative decoding, prefill/decode disaggregation). The ones that answer real questions here:

| Question                                                 | Metric                                                                                                                                                                                   |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is SGLang busy, and are requests waiting?                | `sglang:num_running_reqs`, `sglang:num_queue_reqs`, `sglang:queue_time_seconds` (histogram)                                                                                              |
| Is memory the bottleneck?                                | `sglang:token_usage` (KV cache), `sglang:mamba_usage` (GDN state pool — the one `--mamba-full-memory-ratio` sizes), `sglang:num_retracted_reqs` (requests evicted under memory pressure) |
| How fast is it?                                          | `sglang:gen_throughput`, `sglang:time_to_first_token_seconds`, `sglang:inter_token_latency_seconds`, `sglang:e2e_request_latency_seconds` (histograms)                                   |
| Is prefix caching working? MR reviews reuse long prompts | `sglang:cache_hit_rate`                                                                                                                                                                  |
| How much traffic, and from whom?                         | `sglang:prompt_tokens_total`, `sglang:generation_tokens_total`, `sglang:num_requests_total` — split by `client`, see below                                                               |

Example: p95 time to first token over the last 5 minutes — `histogram_quantile(0.95, sum by (le) (rate(sglang:time_to_first_token_seconds_bucket[5m])))`.

### Load by client

SGLang's metrics don't record which client sent a request on their own. Clients opt in by sending a header with a JSON object of labels:

```
x-custom-labels: {"client": "langgraph-harness"}
```

SGLang only accepts label names listed in `--tokenizer-metrics-allowed-custom-labels` (just `client` here) and drops the rest, so a client can't create arbitrary new series. A malformed header is logged and ignored; the request still succeeds. Requests without the header are counted with no `client` label, so until every client sends one, you see each labelled client plus "everyone else".

langgraph-harness's backend sends `client: langgraph-harness` (set in `backend/src/utils/llm.ts`). Its `supermemory` container also calls SGLang, but it's a prebuilt upstream server configured only through env vars and can't add the header. Its requests land in "everyone else".

What gets the label: per-request metrics — request and token counts, and the latency histograms (time to first token, inter-token, end-to-end). What doesn't: server-wide gauges like queue depth, running requests and KV cache usage, which describe the whole server rather than any one caller. Aborted requests aren't labelled either (an open `TODO` in SGLang's `tokenizer_manager.py` as of `v1.0.0`).

The label is self-reported — a client can send any value. That's fine for understanding load between trusted services on your own network, but don't build quotas or billing on it.

## Model storage and status

Two models are kept in `hf-cache/hub`, both validated end-to-end (tool-calling correctness + throughput):

| Model                           | Quantizer | Role                               | Status                                                              |
| ------------------------------- | --------- | ---------------------------------- | ------------------------------------------------------------------- |
| `QuantTrio/Qwen3.6-35B-A3B-AWQ` | QuantTrio | **Production**                     | ✅ Passes tool-calling test; ~1,050 tok/s aggregate at 8 concurrent |
| `cyankiwi/Qwen3.6-27B-AWQ-INT4` | cyankiwi  | Quality-comparison (dense vs. MoE) | ✅ Passes tool-calling test; ~452 tok/s aggregate at 8 concurrent   |

The throughput figures were measured on `v0.5.22`; re-run `benchmark.sh` to get `v1.0.0` numbers.

End to end on this setup (two RTX 4090s, the production model above), a typical MR review run takes about 1.5 minutes, with a 95th percentile under 4 minutes. Task (code implementation) runs depend on the task: as one example, a dependency-update task that bumps minor and patch versions took about 4 minutes on average, with a 95th percentile around 7 minutes (9 runs). Run time follows the model backend, so expect different timings on other hardware or a hosted provider.

Qwen4 doesn't run on this setup yet; production stays on Qwen3.6.

Known-broken quants for this model family — **kept out of the cache deliberately, do not re-download without re-validating**:

| Model                               | Quantizer | Failure mode                                                                                                                         |
| ----------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `QuantTrio/Qwen3.6-27B-AWQ`         | QuantTrio | Repetition-loop garbage (`reasoning_content` full of a single repeated character) despite a structurally clean `tool_calls` response |
| `cyankiwi/Qwen3.6-35B-A3B-AWQ-4bit` | cyankiwi  | Same repetition-loop failure, at the other model size                                                                                |

### Known issue: quantization-induced repetition loops

This is a **pattern across independent quantizers**, not isolated bad luck with any one provider — worth treating as a real risk class for this specific model family, not a reason to distrust any single source:

- QuantTrio's quant is fine at 35B-A3B, broken at 27B.
- cyankiwi's quant is fine at 27B, broken at 35B-A3B — the exact opposite pairing.
- Qwen's own official FP8 release has separately been reported (internally, this deployment) to show the same message-loop symptom.
- Intel's own model card for `Qwen3.6-35B-A3B-int4-mixed-AutoRound` states directly: _"Some users have reported an infinite loop issue in our INT4 version. We have added fallbacks for certain layers in this release, but it is still unclear whether the issue has been fully resolved."_

**Never trust a clean benchmark run alone.** A model can produce a structurally valid `tool_calls` response while its `reasoning_content` is pure repetition garbage — `test_tool_calling.sh` checks for this specifically, but any manual testing of a new quant must inspect the raw `reasoning_content` field directly, not just check for a non-null `tool_calls`. For the same reason, healthy metrics don't mean healthy output: `/health` and Prometheus can't see this failure.

Untested candidates, if further comparison is needed: `RedHatAI/Qwen3.6-35B-A3B-FP8-dynamic` (more conservative calibration than the official release — keeps vision encoder, linear-attention layers, MoE router, and embeddings at original precision), `palmfuture/Qwen3.6-35B-A3B-GPTQ-Int4` (different quantization algorithm entirely, smaller/less-established source).

## Manual operations

```bash
cd /opt/sglang/docker
docker compose ps                    # status
docker compose logs -f sglang        # tail logs
docker compose stop                  # stop without removing
docker compose up -d                 # start, detached
docker compose restart sglang        # restart in place
```

Every SGLang restart reloads the model, which takes minutes and interrupts every client, not just langgraph-harness — if other services share it, give their owners notice.

### Applying a config change

```bash
cd /opt/sglang/docker
sudo -u sglang cp compose.yaml compose.yaml.bak-$(date +%Y%m%d)
# copy the reviewed docs/sglang/compose.yaml, prometheus.yml and/or grafana/ from the repo into place
sudo -u sglang docker compose config --quiet && echo VALID
sudo -u sglang docker compose up -d
```

`up -d` only recreates services whose config changed. A change to `prometheus.yml` alone isn't a compose config change, so restart Prometheus explicitly to pick it up: `docker compose restart prometheus`.

To switch models, edit `--model-path` in `compose.yaml`, then recreate **only** `sglang`:

```bash
docker compose up -d --force-recreate sglang
```

Without the service name, `--force-recreate` also restarts Prometheus, Grafana and the GPU exporter for no reason.

Validate any change before trusting it:

```bash
bash /opt/sglang/test_tool_calling.sh    # correctness — check reasoning_content manually too
bash /opt/sglang/benchmark.sh            # throughput
```

## Known issues and history

- **CUDA toolkit/driver mismatch**: the system-wide `/usr/bin/nvcc` is CUDA 12.0 (old Ubuntu package); SGLang's dependencies expect CUDA 13.x. Resolved by installing a pip-packaged CUDA 13.3 compiler (`nvidia-cuda-nvcc`) self-contained inside the venv/container, rather than touching the system-wide toolkit (a shared-box risk, avoided deliberately).
- **`flashinfer` / `flashinfer-jit-cache` version drift**: both packages must be pinned to matching versions (`0.7.4` at time of writing, with `lmsysorg/sglang:v1.0.0`) or SGLang refuses to start with a version-mismatch error.
- **MoE tuning script bugs**: `benchmark/kernels/fused_moe_triton/tuning_fused_moe_triton.py` has real, unfixed bugs for `--dtype int4_w4a16` (wrong `block_shape` assumption; a follow-on dtype mismatch requiring dequantization logic the script doesn't implement). **Moot for this deployment anyway** — confirmed via source trace that AWQ MoE layers route through a separate Marlin-based kernel path that never touches the code this tuning script targets. The "Using default MoE kernel config" warning in server logs is expected and does not reflect real performance for this model+quant combination.
- **P2P/NVLink**: not present on RTX 4090 by design (NVIDIA driver restriction, confirmed by NVIDIA engineering, not a hardware limitation) — see the `--disable-custom-all-reduce` row above. A driver patch to unlock this has been demonstrated elsewhere (~10-30% throughput gain on similar hardware) but we haven't attempted it, given the risk of modifying a production driver.

## First-time setup (new server)

1. Create the service account: `useradd -r -s /usr/sbin/nologin -d /opt/sglang -M sglang`. Add to `docker`: `usermod -aG docker sglang`.
2. `mkdir -p /opt/sglang/docker /opt/sglang/hf-cache/hub /opt/sglang/sglang-cache`, then `chown -R sglang:sglang /opt/sglang`.
3. Confirm the CUDA toolkit story before assuming anything: check `nvcc --version` — if it reports an older CUDA than the SGLang image expects, do not touch the system-wide toolkit; resolve it per-environment instead.
4. Copy [`compose.yaml`](https://github.com/vrajpal-jhala/langgraph-harness/blob/main/docs/sglang/compose.yaml), [`prometheus.yml`](https://github.com/vrajpal-jhala/langgraph-harness/blob/main/docs/sglang/prometheus.yml) and [`grafana/`](https://github.com/vrajpal-jhala/langgraph-harness/tree/main/docs/sglang/grafana/) into `/opt/sglang/docker/`, and write `docker/.env` with `LAN_IP` (the server's private LAN address), `GRAFANA_ADMIN_PASSWORD` and `SGLANG_UID`/`SGLANG_GID` (currently unused by the live config, kept for a future attempt at non-root container execution). On different hardware, go through every **Hardware** row in the [settings table](#settings-and-why-each-exists) first.
5. Add any admins needing routine access to the `sglang` group (`usermod -aG sglang <user>`, fresh login required to take effect), then grant `hf-cache/` group-write per the [Accounts and access](#accounts-and-access) section above — deliberately not extended to `docker/`.
6. Pull models into `hf-cache/hub` via `hf download <repo> --local-dir /opt/sglang/hf-cache/hub`.
7. `docker compose up` (foreground, first time) to watch for errors live before detaching.
8. Check Prometheus's targets are all up: `docker compose exec prometheus wget -qO- localhost:9090/api/v1/targets | grep -o '"health":"[a-z]*"'`, and that Grafana's SGLang dashboard opens at `http://<LAN_IP>:3000` with data in its panels.
9. Run `test_tool_calling.sh` and `benchmark.sh` before considering any model change or fresh setup "done" — a server that starts cleanly is not the same claim as a server that answers correctly.
