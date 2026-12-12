# 标准项目目录结构

```text
<project-root>/
├── .env                        # 本地唯一配置与密钥真源（Git 忽略）
├── .env.example                # 仅保留实际使用的变量名占位，无废弃项
├── .gitignore
├── .github/workflows/
│   ├── ci.yml                  # 自动触发：代码检查、类型检查、测试、构建校验
│   └── cd.yml                  # 手动触发：镜像构建推送、数据库迁移、Serverless 发布
├── backend/                    # 纯后端业务与迁移代码（严禁混入任何部署文件）
│   ├── alembic/                # 数据库迁移脚本（含表结构与幂等基础数据）
│   │   ├── env.py
│   │   └── versions/
│   ├── alembic.ini
│   ├── app/
│   │   ├── main.py             # FastAPI 实例组装、CORS 与路由挂载、异常处理器注册
│   │   ├── api/                # 路由层：参数解析、依赖注入、领域异常映射为 HTTP 状态码
│   │   │   ├── deps.py
│   │   │   ├── errors.py
│   │   │   └── <resource>.py
│   │   ├── services/           # 服务层：纯业务逻辑与领域异常（不依赖 FastAPI HTTP 对象）
│   │   │   ├── exceptions.py
│   │   │   └── <domain>.py
│   │   ├── infra/              # 基础设施层：数据库 Repository、外部 HTTP/RPC 客户端封装
│   │   │   ├── repositories/
│   │   │   └── clients/
│   │   ├── db/
│   │   │   ├── models.py       # ORM 模型
│   │   │   └── session.py      # 异步引擎（NullPool）与 Session 管理
│   │   ├── schemas/            # Pydantic 请求与响应模型
│   │   └── core/
│   │       ├── config.py       # Settings：读取根 .env，零默认值
│   │       └── constants.py    # 固定业务 / 协议常量
│   ├── tests/                  # API、配置校验、外部 Client Mock、Alembic 迁移测试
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
    ├── Dockerfile              # 后端生产镜像（构建上下文指向 backend/）
    ├── Dockerfile.dockerignore # BuildKit 会自动识别与 Dockerfile 同名的 ignore 文件
    ├── deploy_serverless.py    # 资源更新、环境变量注入、健康检查与失败回滚
    └── release.sh              # 同步根 .env 到 GitHub Secret 并触发 cd.yml
```

`<resource>.py`、`repositories/`、`clients/` 等子结构是推荐的拆分方式；规模很小时可以先用单文件，变大后按模块拆分。

## 文件归属速查

| 要写的东西 | 放在哪里 |
|---|---|
| 新的 HTTP 接口 | `api/<resource>.py`，在 `main.py` 中 `include_router` |
| 业务规则、流程编排 | `services/<domain>.py` |
| 业务错误（不存在、冲突、权限不足……） | `services/exceptions.py` 定义；`api/errors.py` 映射状态码 |
| SQL 查询 / ORM 读写 | `infra/repositories/` |
| 调用第三方 REST 接口 | `infra/clients/`，基于 `httpx` 的薄封装 |
| 表结构定义 | `db/models.py` |
| 表结构变更、基础数据 | `alembic/versions/` 新迁移 |
| 请求体 / 响应体 | `schemas/` |
| 密钥、连接串、随环境变化的参数 | 根 `.env` + `core/config.py` 字段 + `.env.example` 占位 |
| 固定路径模板、Header 名、阈值、枚举 | `core/constants.py` |
| 镜像构建、云资源发布 | `deploy/` |
| 固定部署参数（区域、仓库、函数名、规格） | `cd.yml` 或 `deploy_serverless.py` 顶部常量 |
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
