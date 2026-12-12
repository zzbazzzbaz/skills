# 部署与 CI/CD（阿里云 FC 3.0 自定义容器）

所有部署相关文件都在 `deploy/` 与 `.github/workflows/`，`backend/` 中不放任何部署文件。示例中的地域、命名空间、函数名为占位，替换为实际值并保持为**文件顶部常量**，不要另建配置文件。

## 目录

1. 一次性前置准备
2. Dockerfile 与 Dockerfile.dockerignore
3. GitHub Secrets
4. ci.yml
5. cd.yml
6. release.sh
7. deploy_serverless.py

---

## 1. 一次性前置准备（控制台手动完成）

部署脚本只负责**更新**已有函数，不负责创建，这样脚本最简单：

1. 在 ACR（个人版即可）创建命名空间与镜像仓库，地域与 FC 相同，并在「访问凭证」中设置固定登录密码。
2. 在 FC 3.0 创建一个**自定义容器**类型的 Web 函数，监听端口与 Dockerfile 一致（示例 9000），并创建 HTTP 触发器（记下触发器名称）。
3. 如果数据库在 VPC 内，给函数配置 VPC；同时数据库白名单需要放行 GitHub Actions runner（CD 中要执行迁移）。
4. 创建 RAM 用户 AK/SK，授予 FC 函数读写权限。

## 2. Dockerfile

构建上下文是 `backend/`：`docker build -f deploy/Dockerfile backend`。

```dockerfile
FROM python:3.14-slim

COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/uv

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    PATH="/app/.venv/bin:$PATH"

WORKDIR /app

COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --no-install-project

COPY . .
RUN uv sync --locked --no-dev

EXPOSE 9000
CMD ["fastapi", "run", "app/main.py", "--host", "0.0.0.0", "--port", "9000"]
```

- 只是一个监听 HTTP 端口的标准 FastAPI 进程，不包含任何 FC 专有 Handler。端口与 `deploy_serverless.py` 的 `PORT` 常量一致。
- `--no-dev` 且未指定 `--group deploy`，所以部署 SDK 不会进入镜像。
- 先复制锁文件安装依赖，再复制源码，充分利用层缓存。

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
| `APP_DOTENV` | 整份根 `.env`，CI 与 CD 都从它还原 `.env` |
| `ALIBABA_CLOUD_ACCESS_KEY_ID` / `ALIBABA_CLOUD_ACCESS_KEY_SECRET` | 调用 FC API |
| `ACR_USERNAME` / `ACR_PASSWORD` | 登录 ACR 个人版推送镜像（个人版不支持用 AK/SK 换取临时登录令牌） |

不要把业务变量拆成单独的 Secret。`.env` 变化后要重新执行 `gh secret set APP_DOTENV < .env`（`release.sh` 会自动做），否则 CI 会因缺少配置而失败。

## 4. ci.yml（自动）

```yaml
name: CI

on:
  push:
  pull_request:

jobs:
  backend:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: astral-sh/setup-uv@v6

      - name: Restore .env
        env:
          APP_DOTENV: ${{ secrets.APP_DOTENV }}
        run: printf '%s\n' "$APP_DOTENV" > .env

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

  docker:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: docker build -f deploy/Dockerfile backend
```

- 直接使用 `APP_DOTENV`，不维护单独的测试配置，也不起 Postgres service。
- 因为这是生产配置，**测试不得连接数据库、不得执行迁移**（见 backend-patterns.md 第 8 节）。
- runner 是一次性虚拟机，`.env` 随 job 结束销毁，无需额外清理步骤。

## 5. cd.yml（仅手动）

```yaml
name: CD

on:
  workflow_dispatch:

concurrency:
  group: cd
  cancel-in-progress: false

env:
  REGISTRY: registry.cn-hangzhou.aliyuncs.com
  IMAGE_REPO: registry.cn-hangzhou.aliyuncs.com/my-namespace/app-backend

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: astral-sh/setup-uv@v6

      - name: Restore .env
        env:
          APP_DOTENV: ${{ secrets.APP_DOTENV }}
        run: printf '%s\n' "$APP_DOTENV" > .env

      - name: Login ACR
        env:
          ACR_USERNAME: ${{ secrets.ACR_USERNAME }}
          ACR_PASSWORD: ${{ secrets.ACR_PASSWORD }}
        run: printf '%s' "$ACR_PASSWORD" | docker login "$REGISTRY" -u "$ACR_USERNAME" --password-stdin

      - name: Build and push image
        run: |
          docker build -f deploy/Dockerfile -t "$IMAGE_REPO:$GITHUB_SHA" backend
          docker push "$IMAGE_REPO:$GITHUB_SHA"

      - name: Migrate database
        working-directory: backend
        run: uv run --locked --no-dev alembic upgrade head

      - name: Deploy to FC
        env:
          ALIBABA_CLOUD_ACCESS_KEY_ID: ${{ secrets.ALIBABA_CLOUD_ACCESS_KEY_ID }}
          ALIBABA_CLOUD_ACCESS_KEY_SECRET: ${{ secrets.ALIBABA_CLOUD_ACCESS_KEY_SECRET }}
        run: uv run --project backend --locked --no-dev --group deploy python deploy/deploy_serverless.py "$IMAGE_REPO:$GITHUB_SHA"

      - name: Remove .env
        if: always()
        run: rm -f .env
```

- **触发方式只有 `workflow_dispatch`**，不要加 `push`、`release` 等自动触发。
- 顺序固定：**还原 .env → 构建推送镜像 → `alembic upgrade head` → 更新 FC + 健康检查（失败回滚）→ 删除 .env**。
- 镜像 tag 使用 `$GITHUB_SHA`，便于定位与回滚。
- `--group deploy` 只在这一步安装 FC SDK。

## 6. release.sh

几行命令串联，用 Shell：

```bash
#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
test -f .env
gh secret set APP_DOTENV < .env
gh workflow run cd.yml --ref "$(git rev-parse --abbrev-ref HEAD)"
```

`workflow_dispatch` 运行的是远端分支上的代码，执行前确保当前分支已推送。需要时可在末尾追加 `gh run watch`。

## 7. deploy_serverless.py

职责：更新 FC 函数镜像 / 环境变量 / 规格 → 等待更新完成 → 健康检查 → 失败自动回滚。

约束：
- FC API 用官方 SDK `alibabacloud-fc20230330`（来自 `backend` 的 `deploy` 依赖组），健康检查等其余逻辑用标准库。
- 直接 import `backend` 的 `Settings` 解析根 `.env`，**只注入 `Settings` 声明的字段**，不维护额外键名列表。FC 环境变量总大小有上限（约 4KB），不要把大段内容放进 `.env`。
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

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from app.core.config import Settings  # noqa: E402

REGION = "cn-hangzhou"
FUNCTION_NAME = "app-backend"
TRIGGER_NAME = "defaultTrigger"
PORT = 9000
CPU = 1.0
MEMORY_MB = 1024
HEALTH_PATH = "/healthz"
UPDATE_TIMEOUT_SECONDS = 600
HEALTH_RETRIES = 10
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


def get_function(client: Client) -> fc_models.Function:
    return client.get_function(FUNCTION_NAME, fc_models.GetFunctionRequest()).body


def update_function(client: Client, image: str, env: dict[str, str]) -> None:
    body = fc_models.UpdateFunctionInput(
        custom_container_config=fc_models.CustomContainerConfig(image=image, port=PORT),
        environment_variables=env,
        cpu=CPU,
        memory_size=MEMORY_MB,
    )
    client.update_function(FUNCTION_NAME, fc_models.UpdateFunctionRequest(body=body))


def wait_until_updated(client: Client) -> None:
    deadline = time.monotonic() + UPDATE_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        function = get_function(client)
        if function.last_update_status == "Successful" and function.state == "Active":
            return
        if function.last_update_status == "Failed" or function.state == "Failed":
            reason = function.last_update_status_reason or function.state_reason
            raise RuntimeError(f"function update failed: {reason}")
        time.sleep(POLL_INTERVAL_SECONDS)
    raise TimeoutError(f"{FUNCTION_NAME} not ready after {UPDATE_TIMEOUT_SECONDS}s")


def endpoint_url(client: Client) -> str:
    trigger = client.get_trigger(FUNCTION_NAME, TRIGGER_NAME).body
    if not trigger.http_trigger or not trigger.http_trigger.url_internet:
        raise RuntimeError(f"missing internet url on trigger {TRIGGER_NAME}")
    return trigger.http_trigger.url_internet.rstrip("/")


def is_healthy(url: str) -> bool:
    for _ in range(HEALTH_RETRIES):
        try:
            with urllib.request.urlopen(f"{url}{HEALTH_PATH}", timeout=10) as response:
                if response.status == 200:
                    return True
        except urllib.error.URLError, TimeoutError:
            pass
        time.sleep(POLL_INTERVAL_SECONDS)
    return False


def deploy(image: str) -> None:
    client = create_client()
    env = container_env()
    previous = get_function(client)
    if not previous.custom_container_config or not previous.custom_container_config.image:
        raise RuntimeError(f"{FUNCTION_NAME} has no custom container image")
    previous_image = previous.custom_container_config.image
    previous_env = previous.environment_variables or {}
    print(f"current image: {previous_image}")

    try:
        update_function(client, image, env)
        wait_until_updated(client)
        if not is_healthy(endpoint_url(client)):
            raise RuntimeError("health check failed")
    except Exception as error:
        print(f"deploy failed: {error}; rolling back to {previous_image}", file=sys.stderr)
        update_function(client, previous_image, previous_env)
        wait_until_updated(client)
        sys.exit(1)

    print(f"deployed {image}")


if __name__ == "__main__":
    deploy(sys.argv[1])


# 执行流程摘要：
# 1. 复用 backend 的 Settings 读取并校验根 .env，提取需注入 FC 的环境变量
# 2. 读取 FC 函数当前镜像与环境变量，作为回滚基线
# 3. 调用 UpdateFunction 更新镜像、环境变量与规格
# 4. 轮询 GetFunction，直至 lastUpdateStatus=Successful 且 state=Active
# 5. 通过 HTTP 触发器公网地址请求 /healthz 做健康检查
# 6. 任一步失败则自动回滚到上一版镜像与环境变量并以非零码退出（不执行 alembic downgrade）
```

- `container_env()` 中列表等复杂类型以 JSON 字符串注入，与 pydantic-settings 解析环境变量的方式对称。
- 更新的是函数的 LATEST 版本，HTTP 触发器默认指向它；不引入版本 / 别名流量切换，保持最简单。
- HTTP 触发器若开启了鉴权，健康检查会失败——面向前端的公开 API 应使用匿名访问的触发器（或改为请求已绑定的自定义域名）。
