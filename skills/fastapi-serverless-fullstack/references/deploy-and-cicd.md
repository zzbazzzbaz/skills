# 部署与 CI/CD（阿里云 FC 3.0 自定义容器）

所有部署相关文件都在 `deploy/` 与 `.github/workflows/`，`backend/` 中不放任何部署文件。示例中的地域、命名空间、函数名为占位，替换为实际值并保持为**文件顶部常量**，不要另建配置文件。

## 目录

1. 一次性前置准备
2. Dockerfile 与 Dockerfile.dockerignore
3. GitHub Secrets
4. CI / CD 职责拆分（两种模式）
5. ci.yml
6. cd.yml
7. release.sh
8. deploy_serverless.py

---

## 1. 一次性前置准备（控制台手动完成）

FC 函数、HTTP 触发器、日志与生命周期配置都由 `deploy_serverless.py` 代码化创建 / 更新，控制台只需准备账号与仓库：

1. **ACR 个人版**：在与 FC 相同的地域创建命名空间与镜像仓库，在「访问凭证」中设置**主账号固定登录密码**，作为 `ACR_USERNAME` / `ACR_PASSWORD`。
   - **不要依赖 RAM 子账号调用 ACR 个人版 `GET /tokens` 换临时密码**：个人版全局只允许 1 个 RAM 子账号，删除旧 RAM 用户后名额可能残留，报 `SUB_USER_LIMIT_EXCEED`。
2. **统一 RAM 子账号**：建一个跨项目复用的 RAM 用户（如 `github-actions-cicd`），授予 `AliyunFCFullAccess`、`AliyunLogFullAccess`，用于调用 FC / SLS API。只创建 1 把 AccessKey，留出第 2 个槽位用于轮换。
3. **SLS**：创建 Project 与 Logstore（名称写进 `deploy_serverless.py` 顶部常量），普通请求日志进 SLS。
4. **数据库默认走公网直连**（最低复杂度优先）：Neon、Supabase、RDS 公网、ECS 公网均可，DSN 加 `?sslmode=require` 开 TLS；数据库白名单放行 GitHub Actions runner（CD 中执行迁移）与 FC 出口。不绑 VPC 还省去 FC 挂载 ENI 的冷启动开销。只有明确禁止数据库公网暴露的企业内网场景，才按需在部署脚本中增加 `vpc_config`。

## 2. Dockerfile

构建上下文是 `backend/`：`docker build -f deploy/Dockerfile backend`。两阶段构建 + 非 root 运行：

```dockerfile
FROM python:3.14-slim AS builder

COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/uv

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never

WORKDIR /app

COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --no-install-project

FROM python:3.14-slim

ENV PATH="/app/.venv/bin:$PATH"

RUN useradd --create-home --shell /usr/sbin/nologin appuser

WORKDIR /app

COPY --from=builder --chown=appuser:appuser /app/.venv /app/.venv
COPY --chown=appuser:appuser app ./app

USER appuser

EXPOSE 9000
CMD ["fastapi", "run", "app/main.py", "--host", "0.0.0.0", "--port", "9000"]
```

- **`builder` 阶段**只安装锁文件依赖；**运行阶段**只拷贝 `/app/.venv` 与 `app/`，不带 `uv`、测试代码和部署 SDK（`--no-dev` 且未指定 `--group deploy`）。
- **`UV_PYTHON_DOWNLOADS=never` 必须设置**：强制 uv 使用镜像自带的 `/usr/local/bin/python3.14`。否则 uv 可能自动下载托管 Python 到 `/root/.local/share/uv/python`，拷到运行阶段后 `.venv/bin/python` 变成悬空软链接，容器直接启动失败。两个阶段的基础镜像必须一致。
- **非 root**：`useradd --create-home` 保证依赖库有可写的 `$HOME`（缓存、配置目录），`USER appuser` 降权运行。
- 只是一个监听 HTTP 端口的标准 FastAPI 进程，不包含任何 FC 专有 Handler。端口与 `deploy_serverless.py` 的 `PORT` 常量一致。

### Dockerfile.dockerignore

BuildKit 会自动使用与 Dockerfile 同目录、同名加 `.dockerignore` 后缀的文件，所以 ignore 规则也留在 `deploy/`：

```text
.venv
**/__pycache__
.pytest_cache
.ruff_cache
tests
.env
```

## 3. GitHub Secrets

| Secret | 用途 |
|---|---|
| `APP_DOTENV` | 整份根 `.env`，CD（以及完整门禁模式的 CI）从它还原 `.env` |
| `ALIBABA_CLOUD_ACCESS_KEY_ID` / `ALIBABA_CLOUD_ACCESS_KEY_SECRET` | 统一 RAM 子账号，调用 FC / SLS API |
| `ACR_USERNAME` / `ACR_PASSWORD` | ACR 个人版主账号固定密码，`docker login` 推送镜像 |

不要把业务变量拆成单独的 Secret。`.env` 变化后要重新执行 `gh secret set APP_DOTENV < .env`（`release.sh` 会自动做）。

## 4. CI / CD 职责拆分（两种模式）

两种模式都遵守：**CI 自动、CD 只手动**；迁移只在 CD 中执行；镜像 tag 用 commit SHA。

| | 轻量快速交付模式（默认，个人 / 迭代频繁） | 完整门禁模式（团队协作 / PR 强校验） |
|---|---|---|
| `ci.yml` 触发 | `push: [main]`（可加 `workflow_dispatch`） | `push` + `pull_request` |
| `ci.yml` 内容 | 只构建后端镜像并推送 ACR（`:${sha}` + `:latest`，GHA Buildx 缓存，约 30s） | 前后端 lint / format / 类型检查 / 测试 + 构建推送镜像 |
| `cd.yml` 内容 | 还原 `.env` → `alembic upgrade head` → 用 ACR 中已有镜像部署 FC（约 40s） | 同左 |
| 回滚 | `./deploy/release.sh <旧 sha>` 重新部署旧镜像 | 同左 |

本地质量检查（ruff / ty / pytest / npm 脚本）在轻量模式下由开发者提交前自行运行。

## 5. ci.yml

### 轻量模式（只构建推送镜像）

```yaml
name: CI

on:
  push:
    branches: [main]
  workflow_dispatch:

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: false

env:
  IMAGE_REPO: registry.cn-hangzhou.aliyuncs.com/my-namespace/app-backend

jobs:
  build-and-push:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: docker/setup-buildx-action@v3
      - uses: docker/login-action@v3
        with:
          registry: registry.cn-hangzhou.aliyuncs.com
          username: ${{ secrets.ACR_USERNAME }}
          password: ${{ secrets.ACR_PASSWORD }}
      - uses: docker/build-push-action@v6
        with:
          context: backend
          file: deploy/Dockerfile
          platforms: linux/amd64
          push: true
          provenance: false
          sbom: false
          tags: |
            ${{ env.IMAGE_REPO }}:${{ github.sha }}
            ${{ env.IMAGE_REPO }}:latest
          cache-from: type=gha
          cache-to: type=gha,mode=max
```

- ACR 个人版的 registry 地址可能是 `crpi-xxxx.<region>.personal.cr.aliyuncs.com` 形式，以控制台显示为准。
- `provenance: false` / `sbom: false`：避免推送多余的 attestation manifest，FC 拉取更干净。

### 完整门禁模式（在轻量模式基础上增加质量 job）

```yaml
on:
  push:
  pull_request:

jobs:
  backend:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:17
        env:
          POSTGRES_USER: tester
          POSTGRES_PASSWORD: tester
        ports: ["5432:5432"]
        options: >-
          --health-cmd pg_isready --health-interval 5s --health-timeout 5s --health-retries 10
    env:
      TEST_DATABASE_URL: postgresql://tester:tester@localhost:5432/postgres
    steps:
      - uses: actions/checkout@v4
      - uses: astral-sh/setup-uv@v6
      - name: Restore .env
        env:
          APP_DOTENV: ${{ secrets.APP_DOTENV }}
        run: |
          umask 077
          printf '%s\n' "$APP_DOTENV" > .env
      - working-directory: backend
        run: |
          uv sync --locked --all-groups
          uv run ruff check . ../deploy
          uv run ruff format --check . ../deploy
          uv run ty check . ../deploy
          uv run pytest

  frontend:
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: frontend
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: npm
          cache-dependency-path: frontend/package-lock.json
      - run: npm ci
      - run: npm run lint
      - run: npm run format:check
      - run: npm run type-check
      - run: npm run test:unit -- --run
      - run: npm run build

  build-and-push:
    needs: [backend, frontend]
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    # steps 同轻量模式
```

- 后端集成测试使用 `services: postgres:17` 提供的 `TEST_DATABASE_URL`（环境变量优先于 `.env` 中的值）；conftest 会新建专用测试库并覆盖 `DATABASE_URL`，**绝不触碰 `.env` 中的业务库**，也没有跨洋网络延迟。
- `APP_DOTENV` 只用于满足 `Settings` 其余字段的 Fail-Fast 校验；外部服务密钥在 conftest 中覆盖为假值。
- **CI 不执行生产迁移**：`alembic upgrade head` 只在测试库上跑，生产迁移只在 CD 中执行。

## 6. cd.yml（仅手动）

```yaml
name: CD

on:
  workflow_dispatch:
    inputs:
      image_tag:
        description: "ACR image tag (leave empty to deploy current commit SHA)"
        required: false
        default: ""

concurrency:
  group: cd
  cancel-in-progress: false

env:
  IMAGE_REPO: registry.cn-hangzhou.aliyuncs.com/my-namespace/app-backend

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: astral-sh/setup-uv@v6
        with:
          python-version: "3.14"

      - name: Restore .env
        env:
          APP_DOTENV: ${{ secrets.APP_DOTENV }}
        run: |
          umask 077
          printf '%s\n' "$APP_DOTENV" > .env

      - name: Migrate database
        working-directory: backend
        run: uv run --locked --no-dev alembic upgrade head

      - name: Deploy to FC
        env:
          ALIBABA_CLOUD_ACCESS_KEY_ID: ${{ secrets.ALIBABA_CLOUD_ACCESS_KEY_ID }}
          ALIBABA_CLOUD_ACCESS_KEY_SECRET: ${{ secrets.ALIBABA_CLOUD_ACCESS_KEY_SECRET }}
          IMAGE_TAG: ${{ inputs.image_tag || github.sha }}
        run: |
          uv run --project backend --locked --no-dev --group deploy \
            python deploy/deploy_serverless.py "$IMAGE_REPO:$IMAGE_TAG"

      - name: Remove .env
        if: always()
        run: rm -f .env
```

- **触发方式只有 `workflow_dispatch`**，不要加 `push`、`release` 等自动触发。
- **不在 CD 中构建镜像**：直接部署 CI 已推送到 ACR 的镜像。`image_tag` 留空则部署当前分支 commit SHA（要求该 commit 的 CI 已成功），填旧 SHA 即快速回滚。
- 顺序固定：**还原 .env → `alembic upgrade head` → 创建/更新 FC + 健康检查（失败回滚）→ 删除 .env**。
- `umask 077`：还原出的 `.env` 只有当前用户可读。
- `--group deploy` 只在这一步安装 FC SDK。

## 7. release.sh

几行命令串联，用 Shell：

```bash
#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
test -f .env
gh secret set APP_DOTENV < .env
if [ $# -gt 0 ]; then
  gh workflow run cd.yml --ref "$(git rev-parse --abbrev-ref HEAD)" -f "image_tag=$1"
else
  gh workflow run cd.yml --ref "$(git rev-parse --abbrev-ref HEAD)"
fi
```

- 用法：`./deploy/release.sh` 部署当前分支 HEAD；`./deploy/release.sh <image_tag>` 部署 / 回滚到指定镜像。
- `workflow_dispatch` 运行的是远端分支上的代码，执行前确保当前分支已推送、且对应 CI 镜像已构建完成。需要时可在末尾追加 `gh run watch`。

## 8. deploy_serverless.py

职责：首次 `CreateFunction` / 后续 `UpdateFunction`（镜像、环境变量、规格、SLS 日志、PreStop）→ 等待就绪 → 幂等维护匿名 HTTP 触发器 → 健康检查 → 失败自动回滚。

约束：
- FC API 用官方 SDK `alibabacloud-fc20230330`（来自 `backend` 的 `deploy` 依赖组），健康检查等其余逻辑用标准库。
- 直接 import `backend` 的 `Settings` 解析根 `.env`，**只注入 `Settings` 声明的字段、原样注入**（不做公网/内网地址替换，不维护额外键名列表）。FC 环境变量总大小有上限（约 4KB），不要把大段内容放进 `.env`。
- 默认不配置 VPC；需要时再按需加 `vpc_config`。
- 自定义容器的 `LifecycleHook.handler` 必须是非空字符串（填 `"pre-stop"` 即可），实际回调的是容器的 `GET /pre-stop`。不需要 PreStop 的项目删掉 `instance_lifecycle_config` 即可。
- 固定部署参数写成顶部常量。
- 回滚恢复上一版**镜像与环境变量**，绝不执行 `alembic downgrade`。
- 文件末尾附中文编号步骤摘要。

```python
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from alibabacloud_fc20230330 import models as fc_models
from alibabacloud_fc20230330.client import Client
from alibabacloud_tea_openapi import models as open_api_models
from Tea.exceptions import TeaException

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from app.core.config import Settings  # noqa: E402

REGION = "cn-hangzhou"
FUNCTION_NAME = "app-backend"
TRIGGER_NAME = "defaultTrigger"
SLS_PROJECT = "app-logs"
SLS_LOGSTORE = "app-backend"
PORT = 9000
CPU = 0.5
MEMORY_MB = 1024
DISK_MB = 512
TIMEOUT_SECONDS = 300
INSTANCE_CONCURRENCY = 20
PRE_STOP_TIMEOUT_SECONDS = 10
HEALTH_PATH = "/healthz"
UPDATE_TIMEOUT_SECONDS = 600
HEALTH_RETRIES = 12
POLL_INTERVAL_SECONDS = 5


def create_client() -> Client:
    return Client(
        open_api_models.Config(
            access_key_id=os.environ["ALIBABA_CLOUD_ACCESS_KEY_ID"],
            access_key_secret=os.environ["ALIBABA_CLOUD_ACCESS_KEY_SECRET"],
            endpoint=f"fcv3.{REGION}.aliyuncs.com",
        )
    )


def container_env() -> dict[str, str]:
    values = Settings().model_dump(mode="json")
    return {
        key.upper(): value if isinstance(value, str) else json.dumps(value)
        for key, value in values.items()
    }


def _is_not_found(err: TeaException, expected_code: str) -> bool:
    if err.code == expected_code:
        return True
    return isinstance(err.data, dict) and err.data.get("statusCode") == 404


def get_function_if_exists(client: Client) -> fc_models.Function | None:
    try:
        return client.get_function(FUNCTION_NAME, fc_models.GetFunctionRequest()).body
    except TeaException as err:
        if _is_not_found(err, "FunctionNotFound"):
            return None
        raise


def _function_fields(image: str, env: dict[str, str]) -> dict:
    return {
        "cpu": CPU,
        "memory_size": MEMORY_MB,
        "disk_size": DISK_MB,
        "timeout": TIMEOUT_SECONDS,
        "instance_concurrency": INSTANCE_CONCURRENCY,
        "internet_access": True,
        "custom_container_config": fc_models.CustomContainerConfig(image=image, port=PORT),
        "instance_lifecycle_config": fc_models.InstanceLifecycleConfig(
            pre_stop=fc_models.LifecycleHook(handler="pre-stop", timeout=PRE_STOP_TIMEOUT_SECONDS)
        ),
        "log_config": fc_models.LogConfig(
            project=SLS_PROJECT,
            logstore=SLS_LOGSTORE,
            enable_request_metrics=True,
            enable_instance_metrics=True,
            log_begin_rule="DefaultRegex",
        ),
        "environment_variables": env,
    }


def create_function(client: Client, image: str, env: dict[str, str]) -> None:
    body = fc_models.CreateFunctionInput(
        function_name=FUNCTION_NAME, runtime="custom-container", **_function_fields(image, env)
    )
    client.create_function(fc_models.CreateFunctionRequest(body=body))


def update_function(client: Client, image: str, env: dict[str, str]) -> None:
    body = fc_models.UpdateFunctionInput(**_function_fields(image, env))
    client.update_function(FUNCTION_NAME, fc_models.UpdateFunctionRequest(body=body))


def wait_until_ready(client: Client) -> None:
    deadline = time.monotonic() + UPDATE_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        function = client.get_function(FUNCTION_NAME, fc_models.GetFunctionRequest()).body
        if function.last_update_status == "Failed" or function.state == "Failed":
            reason = function.last_update_status_reason or function.state_reason
            raise RuntimeError(f"function update failed: {reason}")
        if function.state in ("Active", None) and function.last_update_status in (
            "Successful",
            None,
        ):
            return
        time.sleep(POLL_INTERVAL_SECONDS)
    raise TimeoutError(f"{FUNCTION_NAME} not ready after {UPDATE_TIMEOUT_SECONDS}s")


def ensure_http_trigger(client: Client) -> str:
    trigger_config = json.dumps(
        {
            "authType": "anonymous",
            "methods": ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"],
        }
    )
    try:
        client.get_trigger(FUNCTION_NAME, TRIGGER_NAME)
        exists = True
    except TeaException as err:
        if not _is_not_found(err, "TriggerNotFound"):
            raise
        exists = False

    if exists:
        trigger = client.update_trigger(
            FUNCTION_NAME,
            TRIGGER_NAME,
            fc_models.UpdateTriggerRequest(
                body=fc_models.UpdateTriggerInput(qualifier="LATEST", trigger_config=trigger_config)
            ),
        ).body
    else:
        trigger = client.create_trigger(
            FUNCTION_NAME,
            fc_models.CreateTriggerRequest(
                body=fc_models.CreateTriggerInput(
                    trigger_name=TRIGGER_NAME,
                    trigger_type="http",
                    qualifier="LATEST",
                    trigger_config=trigger_config,
                )
            ),
        ).body

    if not trigger.http_trigger or not trigger.http_trigger.url_internet:
        raise RuntimeError(f"missing internet url on trigger {TRIGGER_NAME}")
    return trigger.http_trigger.url_internet.rstrip("/")


def is_healthy(url: str) -> bool:
    for _ in range(HEALTH_RETRIES):
        try:
            with urllib.request.urlopen(f"{url}{HEALTH_PATH}", timeout=15) as response:
                if response.status == 200:
                    return True
        except urllib.error.URLError, TimeoutError:
            pass
        time.sleep(POLL_INTERVAL_SECONDS)
    return False


def deploy(image: str) -> None:
    client = create_client()
    env = container_env()
    previous = get_function_if_exists(client)
    previous_image: str | None = None
    previous_env: dict[str, str] = {}

    if previous and previous.custom_container_config and previous.custom_container_config.image:
        previous_image = previous.custom_container_config.image
        previous_env = dict(previous.environment_variables or {})
        print(f"current image: {previous_image}")

    try:
        if previous is None:
            print(f"creating {FUNCTION_NAME} with {image}")
            create_function(client, image, env)
        else:
            print(f"updating {FUNCTION_NAME} to {image}")
            update_function(client, image, env)
        wait_until_ready(client)
        fc_url = ensure_http_trigger(client)
        if not is_healthy(fc_url):
            raise RuntimeError("health check failed")
    except Exception as error:
        print(f"deploy failed: {error}", file=sys.stderr)
        if previous_image and previous_image != image:
            print(f"rolling back to {previous_image}", file=sys.stderr)
            update_function(client, previous_image, previous_env)
            wait_until_ready(client)
        sys.exit(1)

    print(f"FC_PUBLIC_URL={fc_url}")
    print(f"deployed {image}")


if __name__ == "__main__":
    deploy(sys.argv[1])


# 执行流程摘要：
# 1. 复用 backend 的 Settings 读取并校验根 .env，原样提取需注入 FC 的环境变量
# 2. 检查 FC 函数是否存在；若存在则记录当前镜像与环境变量作为回滚基线
# 3. 调用 CreateFunction / UpdateFunction 更新容器函数，绑定 PreStop 与 SLS 日志
# 4. 轮询 GetFunction 直至 Active 且更新 Successful，随后创建或更新匿名 HTTP 触发器
# 5. 通过触发器公网地址请求 /healthz 做健康检查并输出 FC_PUBLIC_URL
# 6. 任一步失败且存在上一版镜像时自动回滚到上一版镜像与环境变量（绝不执行 alembic downgrade）
```

- `container_env()` 中列表等复杂类型以 JSON 字符串注入，与 pydantic-settings 解析环境变量的方式对称。
- 更新的是函数的 LATEST 版本，HTTP 触发器指向它；不引入版本 / 别名流量切换，保持最简单。
- 触发器固定为匿名访问（面向前端的公开 API，鉴权由应用自身的 JWT 等完成）；开启平台鉴权会导致健康检查失败。
