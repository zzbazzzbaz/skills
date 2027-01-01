---
name: fastapi-serverless-fullstack
description: 个人工程规范：FastAPI + PostgreSQL + Vue 3 全栈项目，后端以 Docker 自定义容器部署到阿里云函数计算 FC 3.0（镜像在 ACR），通过 GitHub Actions（CI 自动 / CD 手动）交付。只要用户要新建或搭建全栈 / 后端 / API 项目，在 FastAPI、SQLAlchemy、Alembic、pydantic-settings、uv、ruff、ty、Vue 3、Vite、Vitest 项目里新增功能、重构、调整目录结构、写配置或 .env、写数据库迁移、写 Dockerfile、写 ci.yml / cd.yml、写部署或发布脚本、接入 Serverless / 函数计算 / FC / 云函数、在这类项目里接入 Pydantic AI Agent / SSE 流式对话 / Logfire 可观测，或者要审查这类项目是否合规，都应使用本技能，即使用户没有明确提到"规范"二字。
---

# FastAPI 全栈 Serverless 工程规范

这是用户本人的工程规范。目标是让每个新项目一上来就具备同样的骨架：分层清晰、配置只有一个真源、部署与业务代码物理隔离、上线必须人为确认、失败可自动回滚。照着做，用户就不需要在每个项目里重复纠正同样的问题。

**总原则：最低复杂度优先。** 规范没有覆盖到的地方，选步骤最少、文件最少、配置项最少的方案；不要为了“理论上更安全 / 更通用”而增加额外的环境、配置文件或间接层。

## 何时以及如何应用

- **新建项目**：按 [references/project-structure.md](references/project-structure.md) 生成完整目录骨架，再按需读取其余参考文件填充内容。
- **在已有项目中开发**：新代码遵循本规范；如果现有项目已有偏离（例如用了 pnpm、平铺文件），先指出偏离点并询问用户是否要迁移，不要擅自大规模重构。
- **审查代码 / 项目**：使用文末「合规检查清单」逐项核对，输出不合规项及修改建议。
- 用户在当前对话中给出的明确指令优先于本规范。

### 参考文件（按需读取）

| 文件 | 何时读取 |
|---|---|
| [references/project-structure.md](references/project-structure.md) | 新建项目、新增模块、判断文件该放哪 |
| [references/backend-patterns.md](references/backend-patterns.md) | 写 config.py、session.py、异常、Repository、httpx 客户端、Alembic、并发锁、后端测试 |
| [references/ai-agent.md](references/ai-agent.md) | 仅 AI 项目：接入 Pydantic AI Agent、SSE 流式对话与断连取消、Logfire 可观测与 FC 刷盘、Agent 测试 |
| [references/deploy-and-cicd.md](references/deploy-and-cicd.md) | 写 Dockerfile、ci.yml、cd.yml、release.sh、deploy_serverless.py，配置 ACR / RAM / SLS |
| [references/frontend.md](references/frontend.md) | 写 Vue 3 前端代码、前端 API 封装、前端配置 |

---

## 1. 目录与分层

```text
<project-root>/
├── .env / .env.example          # 根 .env 是唯一配置真源（Git 忽略）
├── .github/workflows/ci.yml     # 自动：构建推送镜像到 ACR（完整模式再加全量质量门禁）
├── .github/workflows/cd.yml     # 手动：迁移 → 部署指定镜像到 FC（可回滚）
├── backend/                     # 纯 FastAPI 业务与迁移代码，不放任何部署文件
│   └── app/{main.py, api/{deps,v1}, services, infra/{db,repositories}, schemas, core}
├── frontend/                    # Vue 3 独立工程，独立部署
└── deploy/                      # Dockerfile、deploy_serverless.py、release.sh
```

- **后端单向依赖**：`api → services → infra`，`schemas` 与 `core` 是横切基础层；数据库（`models.py`、`session.py`）属于基础设施，放 `infra/db/`。在 `api/`、`services/` 里直接拿 Session 写查询会让业务逻辑和持久化纠缠在一起，所以查询一律放进 `infra/repositories/`。
- **`schemas/` 是横切数据契约层**：除了 API DTO，还承载外部接口响应模型、服务 / Agent 内部的结构化数据；只放纯 Pydantic 模型，不反向 import 其他层。
- **API 分层**：`api/deps/{common,services}.py` 放依赖，业务路由收口 `api/v1/`，由 `api/v1/router.py` 统一挂 `/api/v1`；`main.py` 只挂 `health.router` 与 `v1_router`。
- **异常唯一收口**：`core/exceptions.py` 定义 `AppError` 及子类，用标准库 `http.HTTPStatus` 声明 `status_code`；`main.py` 一个 `@app.exception_handler(AppError)` 直接读 `exc.status_code`。`services/` 不 import FastAPI，新增异常只改一处。
- **单一职责、拒绝平铺**：一个文件只做一件事，文件变大就按模块拆分。
- **Serverless 无侵入**：后端是标准 Custom Container，不写任何云厂商专有 Handler（如 Mangum 一类适配层）。换平台只需换部署脚本，业务代码零改动。
- **前后端分离部署**：前端独立构建托管，通过 HTTPS 调用后端 JSON API；不要把 `dist` 打进后端镜像或让 FastAPI 挂载静态文件。

## 2. 技术栈与依赖

**后端**
- Python **3.14+**，包管理统一用 **uv**（`pyproject.toml` + `uv.lock`），不用 pip / poetry / requirements.txt。
- 核心依赖：`fastapi[standard]`、`sqlalchemy[asyncio]`、`asyncpg`、`alembic`、`pydantic-settings`、`httpx`。AI Agent 项目再加 Pydantic AI（+ Logfire）。
- 开发依赖：`ruff`（lint + format）、`ty`（类型检查）、`pytest`、`pytest-asyncio`。不用 mypy / black / isort / flake8。
- **依赖声明克制**：已经被 extra 传递带入的包不要重复声明——`fastapi[standard]` 已含 `uvicorn`，`sqlalchemy[asyncio]` 已含 `greenlet`。重复声明会制造版本约束冲突和噪音。判断标准：代码里直接 `import` 的库（如 `httpx`）要声明，只被框架间接使用的不声明。
- 对接轻量第三方 REST 接口时，在 `infra/` 里用 `httpx` 写薄客户端，测试中注入 `httpx.MockTransport`；不要为了几个接口引入重型或非官方 SDK。

**前端**
- **Vue 3 + TypeScript + Vite + Vitest**，界面简洁、清晰、美观。
- 包管理统一用 **npm**（提交 `package-lock.json`），**不用 pnpm / yarn**。

**云服务**
- 后端固定部署到**阿里云函数计算 FC 3.0 的自定义容器（Custom Container）**，镜像推送到同地域的**阿里云 ACR**。
- 其余云产品同样优先全托管 / Serverless，并通过标准协议和通用容器形态对接，业务代码中不出现云厂商专有适配。

## 3. 配置、常量与密钥

- **根 `.env` 是唯一真源**：所有密钥与环境差异参数都放在项目根 `.env`，`backend/app/core/config.py` 直接读取它。`.env.example` 只保留实际在用的变量名占位，删掉废弃项。
- **配置 ≠ 常量**：`.env` 只放密钥、连接地址、跨环境会变的参数。固定的业务 / 协议语义值（路径模板、Header 名、阈值、枚举）写成代码常量，不要放进 `.env`。被 **2 个以上模块共享**时才抽入 `app/core/constants.py`；只在单个文件内用的放该文件顶部；框架自带默认值不重复声明。
- **标准 DSN 真源**：`DATABASE_URL` 写标准 `postgresql://...`，`Settings.sqlalchemy_database_url` 属性转换为 `postgresql+asyncpg://` 供 SQLAlchemy / Alembic 使用；原生 asyncpg 与 `psql` 直接用原值。
- **零默认值（Zero Defaults）+ Fail-Fast**：`Settings`（pydantic-settings）里所有字段都**不设默认值**，并拒绝空字符串。缺配置时应用在启动阶段直接报错，而不是带着错误的兜底值悄悄上线。
- **单一配置链路**：
  - 不建 `deploy/config.json` 之类的中间配置文件，不在 CI/CD 平台把业务变量拆成一个个单独维护。
  - 固定部署参数（云区域、镜像仓库地址、函数名、规格）直接写成 `cd.yml` 或 `deploy_serverless.py` 顶部常量。
  - GitHub Secrets 只放云平台访问凭证（统一 RAM 子账号 AK/SK、ACR 个人版主账号固定密码）和一个 `APP_DOTENV`（整份 `.env` 内容）。
  - `deploy_serverless.py` 直接 import 后端的 `Settings` 来解析 `.env`，只把 `Settings` 声明过的字段**原样**注入容器环境变量——既不用重复维护键名列表，也不会把本地无关密钥（`VITE_*`、`TEST_DATABASE_URL`）带上云。

## 4. 数据库与迁移

- **Serverless 必须显式 `poolclass=NullPool`**：`create_async_engine` 默认就带连接池（`AsyncAdaptedQueuePool`），不传不等于不池化。实例冻结会留下半开连接、多实例扩容会打满 `max_connections`。配 `async_sessionmaker(expire_on_commit=False)`（避免异步下提交后懒加载抛 `MissingGreenlet`），工厂用 `@lru_cache` 懒加载。
- **第三方库要 `asyncpg.Pool` 时**：不建模块级全局池，用 `infra/db/session.py` 的 `get_pg_pool()`（`async with asyncpg.create_pool(..., min_size=1, max_size=2)`）按请求临时建池，经 FastAPI 依赖缓存在单请求内共享。
- **多实例并发控制用纯 PG，不引入 Redis**：同资源防重入用 `pg_try_advisory_xact_lock(hashtext(key))` 快速失败 409；昂贵外部资源懒创建用独立短事务 `SELECT ... FOR UPDATE` + 双重检查（支持 `stale_id` 失效重建）。
- **数据库默认公网直连**（`?sslmode=require`），不默认绑 VPC；只有明确禁止公网的内网库才按需配 `vpc_config`。
- **Alembic 统一收口**：**不写独立 `seed.py`**。表结构和系统必需的基础数据都由 Alembic 迁移管理，数据写入必须幂等（如 `ON CONFLICT DO NOTHING`）。
- **Expand-and-Contract**：
  - CD 中在部署新容器**之前**执行 `alembic upgrade head`。
  - 迁移必须向后兼容（旧版本代码在新表结构上仍能运行）：先加列 / 加表，下一个版本再删旧结构。
  - 部署或健康检查失败时，脚本**自动把 FC 函数回滚到上一版镜像与环境变量，但绝不自动执行 `alembic downgrade`**——自动降级可能丢数据，而向后兼容的迁移本身就允许旧镜像继续运行。
- **测试用真 PG，不大面积手写 FakeRepository**（测试奖杯策略）：独立 `TEST_DATABASE_URL`（专用测试账号，只授 `CREATEDB`）；session 级 fixture 执行 `DROP DATABASE ... WITH (FORCE)` → `CREATE DATABASE` → `alembic upgrade head` → 测试 → `DROP`，并把 `DATABASE_URL` 覆盖到该测试库，绝不碰业务库 / 生产库。CI 用 `services: postgres:17` 提供 `TEST_DATABASE_URL`。外部付费 / 不可控服务用替身：REST 用 `httpx.MockTransport`，LLM 用 Pydantic AI `TestModel` + `agent.override(...)`。生产迁移只在 CD 中执行。

## 5. CI/CD 与发布

- **CI 与 CD 物理分离，镜像只构建一次**：
  - `ci.yml`（自动）：默认**轻量快速交付模式**——`push: [main]` 时构建后端镜像推送 ACR（`:${sha}` + `:latest`，GHA Buildx 缓存）。团队协作 / PR 强校验时切换到**完整门禁模式**：再加前后端 lint、format、类型检查、测试（后端用 `services: postgres:17` 跑集成测试）。
  - `cd.yml`：**只配 `workflow_dispatch`**，不构建镜像：还原 `.env` → `alembic upgrade head` → 部署 ACR 中的指定镜像（可选入参 `image_tag`，留空用当前 commit SHA，填旧 SHA 即回滚）→ `if: always()` 删除 `.env`。
- **一键发布**：`deploy/release.sh [image_tag]` 封装 `gh secret set APP_DOTENV < .env` 与 `gh workflow run cd.yml`。
- **镜像**：两阶段构建 + 非 root（`useradd --create-home`）；`builder` 阶段必须 `UV_PYTHON_DOWNLOADS=never`，否则 `.venv/bin/python` 可能指向 uv 下载的托管 Python，拷贝后成为悬空软链接。
- **全代码化 FC 发布**：`deploy_serverless.py` 覆盖首次 `CreateFunction` 与后续 `UpdateFunction`，幂等维护匿名 HTTP 触发器、SLS 日志与 `PreStop` 生命周期钩子；失败自动回滚镜像与环境变量。
- **阿里云账号**：ACR 个人版用**主账号固定密码** `docker login`（不要依赖 RAM 子账号调 `GET /tokens`，个人版仅限 1 个 RAM 子账号且名额可能残留报 `SUB_USER_LIMIT_EXCEED`）；FC / SLS API 用一个跨项目复用的统一 RAM 子账号（`AliyunFCFullAccess` + `AliyunLogFullAccess`，只占 1 把 AK 留轮换槽位）。
- **脚本语言分工**：几行命令串联用 Shell；涉及云 API、状态轮询、健康检查、失败回滚的部署脚本用 **Python**。调用 FC 使用阿里云官方 SDK `alibabacloud-fc20230330`（比手写签名稳定），其余逻辑（HTTP 健康检查、JSON 等）用标准库。SDK 放在 `backend/pyproject.toml` 的 `deploy` 依赖组中：受 `uv.lock` 锁定，但不会装进生产镜像。

## 6. 代码风格与注释

- **业务代码零冗余注释**：`backend/` 和 `frontend/` 靠分层结构、语义化命名和类型系统自解释，不写行内解释性注释，不写冗余 docstring。你生成的业务代码也照此执行。
- **部署 / 自动化脚本附中文步骤摘要**：`deploy/*.py` 等多步骤脚本，在**文件末尾**用中文按编号（`1. … 2. … 3. …`）列出核心执行流程。

## 7. AI Agent / SSE 流式项目（可选）

包含 LLM Agent 时，额外读取并遵循 [references/ai-agent.md](references/ai-agent.md)（含独立检查清单）。核心要点：

- **`app/agent/` 只被 `services/` 调用**；模型 / Agent / 外部客户端用 `@lru_cache` 工厂懒加载；提示词放 `.md` 并带版本号；工具 docstring 是给 LLM 的说明，必须写。

- **Logfire 只采 Agent 链路**（`instrument_pydantic_ai()` + `dispatch_request(metadata=...)`），普通请求日志交给 SLS；用 `FastAPI(telemetry={"exclude": ...})` 路由白名单 + 自定义 Head `Sampler` 丢弃底层噪声 `CLIENT` Span（Sampler 要有单元测试）。
- **FC 3.0 刷盘两层兜底**：FC 3.0 已无 `PreFreeze`，请求结束 CPU 立即冻结 → ① SSE 收尾 `finally` 中带短超时 `logfire.force_flush()`；② `GET /pre-stop` + `instanceLifecycleConfig.preStop` 在实例销毁前兜底。
- **SSE 断连用 detached-run 模式**：上游流放独立 `asyncio.Task` + `asyncio.Queue`，consumer `finally` 中触发取消令牌并用 `anyio.CancelScope(shield=True, deadline=...)` 给宽限期完成取消落库与刷盘，超时强杀；不要并发轮询 `request.is_disconnected()`。
- 前端持有含 ES 私有字段的第三方实例（如 `@ai-sdk/vue` 的 `Chat`）用 `shallowRef`，不用 `ref`。

---

## 合规检查清单

审查项目或完成一次较大改动后，逐项核对：

**结构**
- [ ] `backend/` 内没有 Dockerfile、部署脚本等部署文件；部署相关全部在 `deploy/`
- [ ] `app/` 顶层只有 `api`、`services`、`infra`、`core`、`schemas`（AI 项目可加 `agent`）；没有顶层 `db/`，没有空目录
- [ ] 依赖方向为 `api → services → infra`，`api/`、`services/` 中没有直接的 Session 查询；`schemas/` 不反向 import 其他层
- [ ] `api/deps/` 拆为 `common.py` + `services.py`；业务路由在 `api/v1/`，由 `api/v1/router.py` 统一挂 `/api/v1`；`main.py` 只挂 `health` 与 `v1_router`
- [ ] 异常集中在 `core/exceptions.py`（`HTTPStatus` 声明状态码），`main.py` 单一 `AppError` 处理器；`services/` 不 import `fastapi`（SSE 流式例外）
- [ ] 无云厂商专有 Handler；FastAPI 不托管前端静态产物

**依赖**
- [ ] 后端用 uv，有 `uv.lock`；未重复声明 `uvicorn`、`greenlet` 等传递依赖
- [ ] 质量工具是 ruff + ty + pytest(-asyncio)
- [ ] 前端用 npm，有 `package-lock.json`，没有 `pnpm-lock.yaml` / `yarn.lock`

**配置**
- [ ] 只有根 `.env` 一个配置源；`.env.example` 与 `Settings` 字段一一对应、无废弃项
- [ ] `Settings` 所有字段无默认值且拒绝空字符串
- [ ] 固定语义值是代码常量而非 `.env`；`constants.py` 只放 ≥2 个模块共享的值
- [ ] `DATABASE_URL` 为标准 `postgresql://`，SQLAlchemy / Alembic 使用 `sqlalchemy_database_url`
- [ ] 没有 `deploy/config.json` 等中间配置；GitHub Secrets 只有云凭证（AK/SK、ACR 登录）与 `APP_DOTENV`

**数据库**
- [ ] 异步引擎显式 `poolclass=NullPool`，`expire_on_commit=False`，Session 工厂 `@lru_cache` 懒加载
- [ ] 没有模块级全局 asyncpg 池；需要时用按请求的 `get_pg_pool()`（`async with`）
- [ ] 并发控制用 advisory lock / `FOR UPDATE` 短事务，没有进程内锁或为此引入的 Redis
- [ ] 没有 `seed.py`；基础数据在 Alembic 中幂等写入
- [ ] 迁移向后兼容；回滚逻辑只回滚镜像与环境变量，不调用 `alembic downgrade`
- [ ] 测试使用独立 `TEST_DATABASE_URL` 建临时测试库，绝不连接业务库 / 生产库；LLM 用 `TestModel`

**CI/CD**
- [ ] `ci.yml` 自动构建并推送镜像（`:sha` + `:latest`）；完整门禁模式下覆盖前后端全部检查并用 `services: postgres:17`
- [ ] `cd.yml` 只有 `workflow_dispatch`、不构建镜像、支持 `image_tag`；部署前执行迁移，`if: always()` 删除 `.env`
- [ ] Dockerfile 两阶段、非 root、`UV_PYTHON_DOWNLOADS=never`
- [ ] `release.sh [image_tag]` 存在；`deploy_serverless.py` 用 FC 官方 SDK（`deploy` 依赖组），支持首次创建、幂等维护匿名触发器 / SLS / PreStop

**风格**
- [ ] 业务代码无冗余注释 / docstring
- [ ] `deploy/*.py` 文件末尾有中文编号步骤摘要
