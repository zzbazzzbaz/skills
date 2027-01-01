# 标准项目目录结构

```text
<project-root>/
├── .env                        # 本地唯一配置与密钥真源（Git 忽略）
├── .env.example                # 仅保留实际使用的变量名占位，无废弃项
├── .gitignore
├── .github/workflows/
│   ├── ci.yml                  # 自动触发：构建推送镜像（轻量模式）或全量门禁（完整模式）
│   └── cd.yml                  # 手动触发：数据库迁移、Serverless 发布 / 回滚
├── backend/                    # 纯后端业务与迁移代码（严禁混入任何部署文件）
│   ├── alembic/                # 数据库迁移脚本（含表结构与幂等基础数据）
│   │   ├── env.py
│   │   └── versions/
│   ├── alembic.ini
│   ├── app/
│   │   ├── main.py             # FastAPI 实例组装、CORS、AppError 处理器、挂载 health 与 v1_router
│   │   ├── api/                # 路由层：参数解析、依赖注入
│   │   │   ├── deps/
│   │   │   │   ├── __init__.py # 保持空白
│   │   │   │   ├── common.py   # 基础设施依赖：SessionDep、CurrentUserDep 等
│   │   │   │   └── services.py # 业务服务依赖：各 XxxServiceDep
│   │   │   ├── health.py       # /healthz（及按需的 /pre-stop）
│   │   │   └── v1/
│   │   │       ├── __init__.py # 保持空白
│   │   │       ├── router.py   # 聚合子路由，统一 prefix="/api/v1"
│   │   │       └── <resource>.py
│   │   ├── services/           # 服务层：纯业务逻辑（不依赖 FastAPI）
│   │   │   └── <domain>.py
│   │   ├── infra/              # 基础设施层：数据库、Repository、外部客户端
│   │   │   ├── db/
│   │   │   │   ├── models.py   # ORM 模型
│   │   │   │   └── session.py  # NullPool 引擎、get_session()、按需 get_pg_pool()
│   │   │   ├── repositories/
│   │   │   └── clients/        # 按需再建
│   │   ├── schemas/            # 横切基础层：纯 Pydantic 数据契约
│   │   └── core/               # 横切基础层
│   │       ├── config.py       # Settings：读取根 .env，零默认值
│   │       ├── exceptions.py   # AppError 及子类（用 http.HTTPStatus 声明状态码）
│   │       └── constants.py    # 按需：≥2 个模块共享的固定值
│   ├── tests/                  # 真 PG 集成测试 + 配置校验 + 外部 Client Mock
│   ├── pyproject.toml
│   └── uv.lock
├── frontend/                   # 前端工程（独立部署，不由 FastAPI 托管）
│   ├── src/
│   │   ├── api/                # 后端 HTTP 接口调用封装
│   │   ├── components/         # 单一职责 UI 组件
│   │   ├── composables/        # 状态管理与组合式业务逻辑
│   │   ├── types/              # TypeScript 类型定义
│   │   ├── utils/              # 纯函数工具
│   │   ├── styles/             # 全局样式
│   │   ├── App.vue
│   │   └── main.ts
│   ├── tests/                  # Vitest 单元测试
│   ├── index.html
│   ├── vite.config.ts
│   ├── package.json
│   └── package-lock.json
└── deploy/                     # 容器化与 Serverless 发布脚本（与业务源码物理隔离）
    ├── Dockerfile              # 两阶段 + 非 root 生产镜像（构建上下文指向 backend/）
    ├── Dockerfile.dockerignore # BuildKit 会自动识别与 Dockerfile 同名的 ignore 文件
    ├── deploy_serverless.py    # 创建/更新函数、触发器、日志、PreStop、健康检查与失败回滚
    └── release.sh              # 同步根 .env 到 GitHub Secret 并触发 cd.yml（可选 image_tag）
```

## 分层规则

`app/` 顶层只有清晰的三层单向依赖 **`api → services → infra`**，加上两个横切基础层 **`core`** 与 **`schemas`**：

- **`infra/db/`**：数据库本身属于基础设施，`models.py` 与 `session.py` 下沉到这里，统一承载所有数据库连接入口（`get_session()`、按需的 `get_pg_pool()` 等）。不再有独立的顶层 `db/`。
- **`schemas/` 是横切基础层，不只是 API DTO**，它承载：
  - API 层的入参 / 出参 DTO；
  - `infra/clients/` 的外部接口响应模型；
  - `services/`（含 AI Agent）内部跨层流转的结构化数据契约，如工具返回值、Agent `output_type`、人机交互（HITL）结构。
  - 唯一边界：`schemas/` 只放纯 Pydantic 模型，**不反向 import** `api/`、`services/`、`infra/`。
- **`core/`**：`config.py`、`exceptions.py` 等，不 import 任何上层，也不 import `fastapi`（唯一例外：AI 项目的 SSE 流式封装 `core/streaming.py`，见 ai-agent.md）。
- **不建空目录**：`infra/clients/`、`core/constants.py` 等用到时再建。
- **AI Agent 项目**可额外有 `app/agent/`（Agent 定义、提示词、工具），由 `services/` 调用；其结构化输入输出模型仍放 `schemas/`，详见 ai-agent.md。
- `<resource>.py`、`repositories/` 等子结构是推荐的拆分方式；规模很小时可以先用单文件，变大后按模块拆分。

## API 路由分层

- API 基础设施（`api/deps/`、`api/health.py`）与业务路由隔离；业务路由统一收口到 `api/v1/`。
- `api/deps/` 拆成两个文件：`common.py`（Session、当前用户、Store 等基础设施依赖）与 `services.py`（各 `XxxServiceDep`），`__init__.py` 保持空白，使用处显式 `from app.api.deps.services import ItemServiceDep`。
- `api/v1/__init__.py` 保持空白，通过显式的 `api/v1/router.py` 聚合子路由并统一挂载 `/api/v1` 前缀。
- `main.py` 只挂载 `health.router` 与 `v1_router` 两个路由。`/healthz`、`/pre-stop` 不带版本前缀，供平台探活与生命周期回调使用。

## 文件归属速查

| 要写的东西 | 放在哪里 |
|---|---|
| 新的业务 HTTP 接口 | `api/v1/<resource>.py`，在 `api/v1/router.py` 中 `include_router` |
| Session / 当前用户 / Store 依赖 | `api/deps/common.py` |
| 业务服务依赖 `XxxServiceDep` | `api/deps/services.py` |
| 健康检查、生命周期回调 | `api/health.py` |
| 业务规则、流程编排 | `services/<domain>.py` |
| 业务错误（不存在、冲突、权限不足……） | `core/exceptions.py`，子类声明 `status_code: HTTPStatus` |
| SQL 查询 / ORM 读写 | `infra/repositories/` |
| 数据库引擎、Session、临时 asyncpg 池 | `infra/db/session.py` |
| 表结构定义 | `infra/db/models.py` |
| 调用第三方 REST 接口 | `infra/clients/`，基于 `httpx` 的薄封装 |
| 表结构变更、基础数据 | `alembic/versions/` 新迁移 |
| 请求体 / 响应体 / 外部接口模型 / Agent 结构化输出 | `schemas/` |
| 密钥、连接串、随环境变化的参数 | 根 `.env` + `core/config.py` 字段 + `.env.example` 占位 |
| 被 ≥2 个模块共享的固定值 | `core/constants.py` |
| 只在单个文件内用的固定值 | 该文件顶部常量 |
| 镜像构建、云资源发布 | `deploy/` |
| 固定部署参数（区域、仓库、函数名、规格） | `ci.yml` / `cd.yml` 或 `deploy_serverless.py` 顶部常量 |
| 前端调后端 | `frontend/src/api/` |
| 前端可复用状态 / 逻辑 | `frontend/src/composables/` |

## .gitignore 要点

```gitignore
.env
.venv/
__pycache__/
.pytest_cache/
.ruff_cache/
node_modules/
dist/
```

`.env.example` 必须提交。
