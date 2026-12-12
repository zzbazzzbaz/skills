---
name: fastapi-serverless-fullstack
description: 个人工程规范：FastAPI + PostgreSQL + Vue 3 全栈项目，后端以 Docker 自定义容器部署到阿里云函数计算 FC 3.0（镜像在 ACR），通过 GitHub Actions（CI 自动 / CD 手动）交付。只要用户要新建或搭建全栈 / 后端 / API 项目，在 FastAPI、SQLAlchemy、Alembic、pydantic-settings、uv、ruff、ty、Vue 3、Vite、Vitest 项目里新增功能、重构、调整目录结构、写配置或 .env、写数据库迁移、写 Dockerfile、写 ci.yml / cd.yml、写部署或发布脚本、接入 Serverless / 函数计算 / FC / 云函数，或者要审查这类项目是否合规，都应使用本技能，即使用户没有明确提到"规范"二字。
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
| [references/backend-patterns.md](references/backend-patterns.md) | 写 config.py、session.py、领域异常、Repository、httpx 客户端、Alembic、后端测试 |
| [references/deploy-and-cicd.md](references/deploy-and-cicd.md) | 写 Dockerfile、ci.yml、cd.yml、release.sh、deploy_serverless.py |
| [references/frontend.md](references/frontend.md) | 写 Vue 3 前端代码、前端 API 封装、前端配置 |

---

## 1. 目录与分层

```text
<project-root>/
├── .env / .env.example          # 根 .env 是唯一配置真源（Git 忽略）
├── .github/workflows/ci.yml     # 自动：lint / format / 类型 / 测试 / 构建校验
├── .github/workflows/cd.yml     # 手动：构建镜像 → 迁移 → Serverless 发布
├── backend/                     # 纯 FastAPI 业务与迁移代码，不放任何部署文件
│   └── app/{main.py, api, services, infra, db, schemas, core}
├── frontend/                    # Vue 3 独立工程，独立部署
└── deploy/                      # Dockerfile、deploy_serverless.py、release.sh
```

- **后端单向依赖**：`api → services → infra → db`，`schemas` 与 `core` 是横切基础层。反向依赖或在 `api/`、`services/` 里直接拿 Session 写查询都会让业务逻辑和持久化纠缠在一起，测试也没法替换，所以查询一律放进 `infra/` 的 Repository。
- **协议与业务解耦**：`services/` 只抛自定义领域异常（`services/exceptions.py`），不 import 任何 FastAPI / HTTP 对象；由 `api/` 统一映射成 HTTP 状态码。这样服务层可以被脚本、任务、测试直接复用。
- **单一职责、拒绝平铺**：一个文件只做一件事，文件变大就按模块拆分。
- **Serverless 无侵入**：后端是标准 Custom Container，不写任何云厂商专有 Handler（如 Mangum 一类适配层）。换平台只需换部署脚本，业务代码零改动。
- **前后端分离部署**：前端独立构建托管，通过 HTTPS 调用后端 JSON API；不要把 `dist` 打进后端镜像或让 FastAPI 挂载静态文件。

## 2. 技术栈与依赖

**后端**
- Python **3.14+**，包管理统一用 **uv**（`pyproject.toml` + `uv.lock`），不用 pip / poetry / requirements.txt。
- 核心依赖：`fastapi[standard]`、`sqlalchemy[asyncio]`、`asyncpg`、`alembic`、`pydantic-settings`、`httpx`。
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
- **配置 ≠ 常量**：`.env` 只放密钥、连接地址、跨环境会变的参数。固定的业务 / 协议语义值（外部 API 路径模板、自定义 Header 名、业务阈值、固定枚举）写进 `app/core/constants.py`，不要放进 `.env`——它们不随环境变化，放进 `.env` 只会增加部署时出错的面。
- **零默认值（Zero Defaults）+ Fail-Fast**：`Settings`（pydantic-settings）里所有字段都**不设默认值**，并拒绝空字符串。缺配置时应用在启动阶段直接报错，而不是带着错误的兜底值悄悄上线。
- **单一配置链路**：
  - 不建 `deploy/config.json` 之类的中间配置文件，不在 CI/CD 平台把业务变量拆成一个个单独维护。
  - 固定部署参数（云区域、镜像仓库地址、函数名、规格）直接写成 `cd.yml` 或 `deploy_serverless.py` 顶部常量。
  - GitHub Secrets 只放云平台访问凭证（阿里云 AK/SK、ACR 登录用户名 / 密码）和一个 `APP_DOTENV`（整份 `.env` 内容）。CI 和 CD 都从 `APP_DOTENV` 还原 `.env`，不另外维护一套测试配置。
  - `deploy_serverless.py` 直接 import 后端的 `Settings` 来解析 `.env`，只把 `Settings` 声明过的字段注入容器环境变量——既不用重复维护键名列表，也不会把本地无关密钥带上云。

## 4. 数据库与迁移

- **Serverless 用 `NullPool`**：实例会被冻结、扩缩容，连接池里的连接会失效或把数据库连接数打满，所以异步引擎使用无连接池模式。
- **Alembic 统一收口**：**不写独立 `seed.py`**。表结构和系统必需的基础数据都由 Alembic 迁移管理，数据写入必须幂等（如 `ON CONFLICT DO NOTHING`）。
- **Expand-and-Contract**：
  - CD 中在部署新容器**之前**执行 `alembic upgrade head`。
  - 迁移必须向后兼容（旧版本代码在新表结构上仍能运行）：先加列 / 加表，下一个版本再删旧结构。
  - 部署或健康检查失败时，脚本**自动把 FC 函数回滚到上一版镜像与环境变量，但绝不自动执行 `alembic downgrade`**——自动降级可能丢数据，而向后兼容的迁移本身就允许旧镜像继续运行。
- **CI 测试不连接数据库**：CI 使用的就是生产 `.env`，所以测试不能写库，也不能执行 `alembic upgrade`（否则每次 push 都等于自动上线迁移）。API 测试用 `dependency_overrides` 替换服务，外部接口用 `httpx.MockTransport`，迁移只做静态检查（如单一 head）。

## 5. CI/CD 与发布

- **CI 与 CD 物理分离**：
  - `ci.yml`：`push` / `pull_request` 自动触发，覆盖前后端全部子工程的 lint、format 检查、类型检查、单元测试、构建检查（含 Docker 镜像构建校验）。测试所需配置直接从 `APP_DOTENV` 还原。
  - `cd.yml`：**只配 `workflow_dispatch`**，绝不在每次 push 时自动上线。运行时把 `APP_DOTENV` 还原为根 `.env` 供迁移和部署读取，并在 `if: always()` 步骤中删除。
- **一键发布**：`deploy/release.sh` 封装 `gh secret set APP_DOTENV < .env` 与 `gh workflow run cd.yml`。
- **脚本语言分工**：几行命令串联用 Shell；涉及云 API、状态轮询、健康检查、失败回滚的部署脚本用 **Python**。调用 FC 使用阿里云官方 SDK `alibabacloud-fc20230330`（比手写签名稳定），其余逻辑（HTTP 健康检查、JSON 等）用标准库。SDK 放在 `backend/pyproject.toml` 的 `deploy` 依赖组中：受 `uv.lock` 锁定，但不会装进生产镜像。

## 6. 代码风格与注释

- **业务代码零冗余注释**：`backend/` 和 `frontend/` 靠分层结构、语义化命名和类型系统自解释，不写行内解释性注释，不写冗余 docstring。你生成的业务代码也照此执行。
- **部署 / 自动化脚本附中文步骤摘要**：`deploy/*.py` 等多步骤脚本，在**文件末尾**用中文按编号（`1. … 2. … 3. …`）列出核心执行流程。

---

## 合规检查清单

审查项目或完成一次较大改动后，逐项核对：

**结构**
- [ ] `backend/` 内没有 Dockerfile、部署脚本等部署文件；部署相关全部在 `deploy/`
- [ ] 后端依赖方向为 `api → services → infra → db`，`api/`、`services/` 中没有直接的 Session 查询
- [ ] `services/` 不 import `fastapi`，只抛领域异常；`api/` 负责映射 HTTP 状态码
- [ ] 无云厂商专有 Handler；FastAPI 不托管前端静态产物

**依赖**
- [ ] 后端用 uv，有 `uv.lock`；未重复声明 `uvicorn`、`greenlet` 等传递依赖
- [ ] 质量工具是 ruff + ty + pytest(-asyncio)
- [ ] 前端用 npm，有 `package-lock.json`，没有 `pnpm-lock.yaml` / `yarn.lock`

**配置**
- [ ] 只有根 `.env` 一个配置源；`.env.example` 与 `Settings` 字段一一对应、无废弃项
- [ ] `Settings` 所有字段无默认值且拒绝空字符串
- [ ] 固定语义值在 `constants.py`，不在 `.env`
- [ ] 没有 `deploy/config.json` 等中间配置；GitHub Secrets 只有云凭证（AK/SK、ACR 登录）与 `APP_DOTENV`

**数据库**
- [ ] 异步引擎使用 `NullPool`
- [ ] 没有 `seed.py`；基础数据在 Alembic 中幂等写入
- [ ] 迁移向后兼容；回滚逻辑只回滚镜像与环境变量，不调用 `alembic downgrade`
- [ ] 测试不连接数据库、不执行 `alembic upgrade`（CI 使用生产 `.env`）

**CI/CD**
- [ ] `ci.yml` 自动触发、从 `APP_DOTENV` 还原 `.env`、覆盖前后端全部检查；`cd.yml` 只有 `workflow_dispatch`
- [ ] `cd.yml` 在部署前执行迁移，并在 `if: always()` 中删除还原出的 `.env`
- [ ] `release.sh` 存在；`deploy_serverless.py` 用 FC 官方 SDK（`deploy` 依赖组），其余用标准库

**风格**
- [ ] 业务代码无冗余注释 / docstring
- [ ] `deploy/*.py` 文件末尾有中文编号步骤摘要
