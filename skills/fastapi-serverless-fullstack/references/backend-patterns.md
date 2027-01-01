# 后端实现模式

示例中的业务名（`Item`、`Weather`）只是占位，按实际领域替换。业务代码保持零注释，本文件中的代码也遵循这一点。

## 目录

1. pyproject.toml
2. 配置：config.py / constants.py / .env.example
3. 数据库 Session（NullPool）与临时 asyncpg 池
4. 分层：统一异常 → Repository → Service → API
5. main.py 组装
6. 外部 HTTP 客户端（httpx 薄封装）
7. Alembic
8. 多实例并发控制（纯 PG，零 Redis）
9. 测试（真 PG 集成测试）

---

## 1. pyproject.toml

```toml
[project]
name = "backend"
version = "0.1.0"
requires-python = ">=3.14"
dependencies = [
    "fastapi[standard]",
    "sqlalchemy[asyncio]",
    "asyncpg",
    "alembic",
    "pydantic-settings",
    "httpx",
]

[dependency-groups]
dev = ["ruff", "ty", "pytest", "pytest-asyncio"]
deploy = ["alibabacloud-fc20230330"]

[tool.pytest.ini_options]
pythonpath = ["."]
asyncio_mode = "auto"
asyncio_default_fixture_loop_scope = "function"
testpaths = ["tests"]

[tool.ruff]
line-length = 100

[tool.ruff.lint]
select = ["E", "F", "I", "UP", "B", "SIM", "ASYNC"]

[tool.ruff.lint.isort]
known-third-party = ["alembic"]
```

- 用 `uv add <pkg>` / `uv add --dev <pkg>` 管理依赖，提交 `uv.lock`。
- `deploy` 组只给 `deploy/deploy_serverless.py` 使用（`uv add --group deploy alibabacloud-fc20230330`）。uv 默认只安装 `dev` 组，镜像里又是 `--no-dev`，所以 SDK 不会进入生产镜像。
- 不声明 `uvicorn`（`fastapi[standard]` 已含）和 `greenlet`（`sqlalchemy[asyncio]` 已含）。判断标准：代码里直接 `import` 的库要声明（如 `httpx`、`asyncpg`），只是被框架在运行期间接使用的库不声明。

## 2. 配置

### app/core/config.py

```python
from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

ENV_FILE = Path(__file__).resolve().parents[3] / ".env"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=ENV_FILE,
        env_file_encoding="utf-8",
        extra="ignore",
        str_min_length=1,
        str_strip_whitespace=True,
    )

    database_url: str
    cors_origins: list[str]
    weather_api_base_url: str
    weather_api_key: str

    @property
    def sqlalchemy_database_url(self) -> str:
        if self.database_url.startswith("postgresql://"):
            return self.database_url.replace("postgresql://", "postgresql+asyncpg://", 1)
        return self.database_url


@lru_cache
def get_settings() -> Settings:
    return Settings()
```

要点：
- `parents[3]` 从 `backend/app/core/config.py` 回到项目根，读取根 `.env`。容器里没有 `.env` 文件时，pydantic-settings 会自动改为读取真实环境变量（由部署脚本注入）。
- **每个字段都没有默认值**；`str_min_length=1` 让空字符串也校验失败。这样缺配置会在启动时立即报错。
- `extra="ignore"`：根 `.env` 还有前端用的 `VITE_*` 与测试用的 `TEST_DATABASE_URL`，后端 `Settings` 忽略它们。
- 列表等复杂类型在 `.env` 中写 JSON：`CORS_ORIGINS=["https://app.example.com"]`。
- **`DATABASE_URL` 统一写标准 `postgresql://...`**，不写 SQLAlchemy 专有的 `postgresql+asyncpg://`。SQLAlchemy 与 Alembic 使用 `sqlalchemy_database_url` 属性自动转换；原生 `asyncpg`（第三方 Store、`get_pg_pool()`）和 `psql` 直接用 `database_url`。一份配置兼容所有消费者。

### app/core/constants.py（按需建档）

`.env` 只放密钥、连接地址和随环境变化的参数；不随环境变化的固定语义值写成代码常量。放在哪里看共享范围：

- 被 **2 个以上模块共享**的固定值 → 抽入 `core/constants.py`；
- 只在单个文件内部使用的 → 直接放该文件顶部，不进 `constants.py`；
- 框架 / 库自带的默认值（如某 Store 的默认表前缀）→ 不重复声明。

```python
WEATHER_API_KEY_HEADER = "X-Api-Key"
EXTERNAL_REQUEST_TIMEOUT_SECONDS = 10.0
```

### .env.example（项目根）

只列 `Settings` 实际用到的键，外加前端 `VITE_*` 与测试 `TEST_DATABASE_URL`，值为占位，删掉任何不再使用的键：

```dotenv
# backend
DATABASE_URL=postgresql://user:password@host:5432/dbname
CORS_ORIGINS=["http://localhost:5173"]
WEATHER_API_BASE_URL=https://api.example.com
WEATHER_API_KEY=

# test (pytest only)
TEST_DATABASE_URL=postgresql://tester:password@host:5432/postgres

# frontend
VITE_API_BASE_URL=http://localhost:8000
```

新增配置时三处同步：`Settings` 字段、根 `.env`、`.env.example`。数据库走公网时在 DSN 末尾加 `?sslmode=require`。

## 3. 数据库 Session

### app/infra/db/session.py

```python
from collections.abc import AsyncIterator
from functools import lru_cache

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.core.config import get_settings


@lru_cache
def get_session_factory() -> async_sessionmaker[AsyncSession]:
    engine = create_async_engine(get_settings().sqlalchemy_database_url, poolclass=NullPool)
    return async_sessionmaker(engine, expire_on_commit=False)


async def get_session() -> AsyncIterator[AsyncSession]:
    async with get_session_factory().begin() as session:
        yield session
```

- **`poolclass=NullPool` 不能省略**：`create_async_engine` **默认就会启用连接池**（`AsyncAdaptedQueuePool`，`pool_size=5, max_overflow=10`），不传 `poolclass` 不等于没有连接池。Serverless 必须显式传 `NullPool`：每次开事务时建连，Session 关闭时立即断开物理连接。否则实例冻结后池里会留下半开僵尸连接，多实例并发扩容时每个实例各占一池，很快打爆数据库 `max_connections`。
- **`async_sessionmaker(..., expire_on_commit=False)`**：`async_sessionmaker` 是异步 Session 工厂；关闭提交后过期，是为了避免提交后访问 ORM 属性触发隐式同步懒加载——异步模式下那会直接抛 `MissingGreenlet`。
- **`@lru_cache` 懒加载 `get_session_factory()`**：不在模块 import 时创建引擎，避免把连接锁死在 `.env` 开发库；测试 fixture 改 `DATABASE_URL` 后 `cache_clear()` 即可切到测试库。
- `get_session_factory().begin()`：请求成功自动提交、异常自动回滚，事务边界在依赖注入层，服务层不接触 Session。
- `infra/db/session.py` **零 `fastapi` import**，`Depends` 组装放在 `api/deps/common.py`。

### 按请求临时 asyncpg 池（第三方库要求传 `asyncpg.Pool` 时）

有些库（如 Pydantic AI 的 `PostgresConversationStore` / `PostgresStepStore`）要求 `asyncpg.Pool` 而不是 SQLAlchemy Session。Serverless 下**不能建模块级全局长连接池**（同样会产生半开连接并耗尽连接数），而是按请求创建一个很小的临时池：

```python
import asyncpg


async def get_pg_pool() -> AsyncIterator[asyncpg.Pool]:
    async with asyncpg.create_pool(get_settings().database_url, min_size=1, max_size=2) as pool:
        yield pool
```

- 必须 `async with asyncpg.create_pool(...)`。写成未 `await` 的 `pool = asyncpg.create_pool(...)` 静态检查可能不报错，运行时才抛 `InterfaceError`。
- 在 `api/deps/common.py` 用 `Depends(get_pg_pool)` 组装各 Store；FastAPI 依赖缓存让同一请求内的多个 Store 共享这一个池，响应结束后自动关闭。

### app/infra/db/models.py

```python
from sqlalchemy import String
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    pass


class Item(Base):
    __tablename__ = "items"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(100), unique=True)
```

## 4. 分层

### core/exceptions.py（异常唯一收口）

异常基类与子类放在横切基础层，直接用标准库 `http.HTTPStatus` 声明状态码，不依赖 FastAPI。新增异常只改这一个文件，不再维护「领域异常 + 映射表」两处：

```python
from http import HTTPStatus


class AppError(Exception):
    status_code: HTTPStatus = HTTPStatus.BAD_REQUEST


class UnauthorizedError(AppError):
    status_code = HTTPStatus.UNAUTHORIZED


class ForbiddenError(AppError):
    status_code = HTTPStatus.FORBIDDEN


class NotFoundError(AppError):
    status_code = HTTPStatus.NOT_FOUND


class ConflictError(AppError):
    status_code = HTTPStatus.CONFLICT


class ExternalServiceError(AppError):
    status_code = HTTPStatus.BAD_GATEWAY
```

### infra/repositories/items.py

所有查询都在这里，`api/` 和 `services/` 不直接写 SQL / ORM 查询：

```python
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.infra.db.models import Item


class ItemRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def get(self, item_id: int) -> Item | None:
        return await self._session.get(Item, item_id)

    async def get_by_name(self, name: str) -> Item | None:
        return await self._session.scalar(select(Item).where(Item.name == name))

    async def add(self, item: Item) -> Item:
        self._session.add(item)
        await self._session.flush()
        return item
```

### services/items.py

不 import `fastapi`，只抛 `core/exceptions.py` 中的异常：

```python
from app.core.exceptions import ConflictError, NotFoundError
from app.infra.db.models import Item
from app.infra.repositories.items import ItemRepository


class ItemService:
    def __init__(self, items: ItemRepository) -> None:
        self._items = items

    async def get_item(self, item_id: int) -> Item:
        item = await self._items.get(item_id)
        if item is None:
            raise NotFoundError(f"item {item_id} not found")
        return item

    async def create_item(self, name: str) -> Item:
        if await self._items.get_by_name(name) is not None:
            raise ConflictError(f"item {name} already exists")
        return await self._items.add(Item(name=name))
```

### api/deps/common.py 与 api/deps/services.py

`api/deps/__init__.py` 保持空白。

```python
from typing import Annotated

from fastapi import Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.infra.db.session import get_session

SessionDep = Annotated[AsyncSession, Depends(get_session)]
```

```python
from typing import Annotated

from fastapi import Depends

from app.api.deps.common import SessionDep
from app.infra.repositories.items import ItemRepository
from app.services.items import ItemService


def get_item_service(session: SessionDep) -> ItemService:
    return ItemService(ItemRepository(session))


ItemServiceDep = Annotated[ItemService, Depends(get_item_service)]
```

鉴权类依赖（`CurrentUserDep`）、`PgPoolDep` 与各种 Store 依赖同样放 `common.py`。

### schemas/items.py 与 api/v1/items.py

```python
from pydantic import BaseModel, ConfigDict, Field


class ItemCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)


class ItemRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
```

```python
from fastapi import APIRouter, status

from app.api.deps.services import ItemServiceDep
from app.schemas.items import ItemCreate, ItemRead

router = APIRouter(prefix="/items", tags=["items"])


@router.get("/{item_id}")
async def read_item(item_id: int, service: ItemServiceDep) -> ItemRead:
    return ItemRead.model_validate(await service.get_item(item_id))


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_item(payload: ItemCreate, service: ItemServiceDep) -> ItemRead:
    return ItemRead.model_validate(await service.create_item(payload.name))
```

### api/v1/router.py

`api/v1/__init__.py` 保持空白，聚合在显式的 `router.py`：

```python
from fastapi import APIRouter

from app.api.v1 import items

router = APIRouter(prefix="/api/v1")
router.include_router(items.router)
```

## 5. main.py

```python
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api import health
from app.api.v1.router import router as v1_router
from app.core.config import get_settings
from app.core.exceptions import AppError

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=get_settings().cors_origins,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(AppError)
async def handle_app_error(request: Request, exc: AppError) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content={"detail": str(exc)})


app.include_router(health.router)
app.include_router(v1_router)
```

`api/health.py` 提供部署脚本健康检查用的端点（不带 `/api/v1` 前缀）：

```python
from fastapi import APIRouter

router = APIRouter()


@router.get("/healthz")
async def healthz() -> dict[str, str]:
    return {"status": "ok"}
```

需要在实例销毁前做收尾（如刷出可观测缓冲）时，再在这里加 `GET /pre-stop`，见 ai-agent.md 第 7 节。

本地运行：`cd backend && uv run fastapi dev app/main.py`。

## 6. 外部 HTTP 客户端

在 `infra/clients/` 用 `httpx` 写薄封装，构造函数接收可选 `transport` 以便测试注入 `httpx.MockTransport`。不为几个接口引入重型 / 非官方 SDK。

```python
import httpx

from app.core.constants import EXTERNAL_REQUEST_TIMEOUT_SECONDS, WEATHER_API_KEY_HEADER
from app.schemas.weather import Forecast

FORECAST_PATH = "/v1/forecast/{city}"


class WeatherClient:
    def __init__(
        self,
        base_url: str,
        api_key: str,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._client = httpx.AsyncClient(
            base_url=base_url,
            headers={WEATHER_API_KEY_HEADER: api_key},
            timeout=EXTERNAL_REQUEST_TIMEOUT_SECONDS,
            transport=transport,
        )

    async def forecast(self, city: str) -> Forecast:
        response = await self._client.get(FORECAST_PATH.format(city=city))
        response.raise_for_status()
        return Forecast.model_validate(response.json())

    async def aclose(self) -> None:
        await self._client.aclose()
```

- `FORECAST_PATH` 只在本文件使用，所以放文件顶部；Header 名和超时被多个客户端共享，才放 `core/constants.py`。
- 外部响应模型 `Forecast` 放在 `schemas/`（横切层），不放在 `infra/` 里。
- 服务层捕获 `httpx.HTTPError` 并转换为 `ExternalServiceError`。客户端通过 `api/deps/common.py` 中的 yield 依赖创建与关闭（读取 `get_settings()` 的 base_url / key）。

## 7. Alembic

- `alembic.ini` 中设置 `script_location = %(here)s/alembic`，**不填写** `sqlalchemy.url`——数据库地址只来自 `Settings`。
- 不写 `seed.py`；系统必需的基础数据放进迁移，且必须幂等。

### alembic/env.py（异步）

```python
import asyncio
from logging.config import fileConfig

from alembic import context
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

from app.core.config import get_settings
from app.infra.db.models import Base

config = context.config
if config.config_file_name is not None:
    fileConfig(config.config_file_name)

target_metadata = Base.metadata


def run_migrations(connection: Connection) -> None:
    context.configure(connection=connection, target_metadata=target_metadata)
    with context.begin_transaction():
        context.run_migrations()


async def run_async_migrations() -> None:
    engine = create_async_engine(get_settings().sqlalchemy_database_url, poolclass=NullPool)
    async with engine.connect() as connection:
        await connection.run_sync(run_migrations)
    await engine.dispose()


asyncio.run(run_async_migrations())
```

`env.py` 每次调用 `get_settings()`，所以测试 fixture 清缓存并改 `DATABASE_URL` 后，`command.upgrade(cfg, "head")` 会作用于测试库。

### 幂等基础数据迁移

```python
from alembic import op


def upgrade() -> None:
    op.execute(
        """
        INSERT INTO roles (code, name)
        VALUES ('admin', '管理员'), ('member', '成员')
        ON CONFLICT (code) DO NOTHING
        """
    )


def downgrade() -> None:
    op.execute("DELETE FROM roles WHERE code IN ('admin', 'member')")
```

`downgrade()` 仅供人工排障使用，任何自动化流程都不调用它。

### Expand-and-Contract 示例（重命名列 `title` → `name`）

1. **版本 N（expand）**：迁移新增 `name` 列（可空）并回填数据；代码写入两列、读取 `name`。旧镜像仍读写 `title`，可以正常运行 → 部署失败时可以安全回滚镜像。
2. **版本 N+1（contract）**：确认版本 N 稳定后，迁移删除 `title` 列并补上约束；代码只用 `name`。

一次迁移里不要同时做「新增」和「删除旧结构」。

## 8. 多实例并发控制（纯 PG，零 Redis）

FC 3.0 会水平扩出多个实例，进程内 `asyncio.Lock` 失效。不要为了并发锁额外引入 Redis，PostgreSQL 原生能力足以覆盖两类典型场景，代码都放在 Repository 中。

### 同资源防并发重入：事务级 advisory lock（快速失败 409）

```python
async def try_lock(self, key: str) -> bool:
    acquired = await self._session.scalar(
        select(func.pg_try_advisory_xact_lock(func.hashtext(key)))
    )
    return bool(acquired)
```

服务层拿不到锁就抛 `ConflictError`。锁在请求主事务中获取并绑定事务生命周期：正常结束、抛异常、SSE 客户端提前断连导致回滚，锁都会随事务立即释放，不会死锁或漏释放。

### 昂贵外部资源懒创建：独立短事务 + `FOR UPDATE` + 双重检查

```python
async def get_or_create_resource(
    self,
    owner_id: UUID,
    create: Callable[[], Awaitable[str]],
    stale_id: str | None = None,
) -> str | None:
    async with get_session_factory().begin() as session:
        owner = await session.scalar(
            select(Owner).where(Owner.id == owner_id).with_for_update()
        )
        if owner is None:
            return None
        if owner.resource_id and owner.resource_id != stale_id:
            return owner.resource_id
        resource_id = await create()
        await session.execute(
            update(Owner).where(Owner.id == owner_id).values(resource_id=resource_id)
        )
        return resource_id
```

- **另开独立短事务**，创建完成立即提交释放行锁；不要绑在外层长请求事务（如整段 SSE 对话）上，否则其他并发请求会被长时间阻塞，或在外层提交前读不到新 ID。
- 拿到行锁后**再检查一次**是否已被别的实例创建。
- `stale_id`：调用方发现旧资源已失效（如沙箱过期）时传入，命中则重建，实现失效自愈。

## 9. 测试（真 PG 集成测试）

对重数据库、重框架集成的后端，采用**测试奖杯（Testing Trophy）**策略：以真实数据库上的 API 集成测试为主体，而不是大面积手写 `FakeRepository`。

- **数据库用真的**：独立的 `TEST_DATABASE_URL`（专用测试账号，只授 `CREATEDB`，与开发库 / 生产库隔离）。fixture 基于它新建一个专用测试库，并把 `DATABASE_URL` 覆盖为该测试库，所以测试永远不会碰 `.env` 里的业务库。
- **CI 中**由 GitHub Actions 原生 `services: postgres:17` 容器提供 `TEST_DATABASE_URL`（见 deploy-and-cicd.md），不连生产库、无跨洋延迟。
- **外部付费 / 不可控服务用替身**：第三方 REST 用 `httpx.MockTransport`；LLM 用 Pydantic AI 原生 `TestModel` + `agent.override(...)`（见 ai-agent.md 第 8 节）。
- `tests/` 至少覆盖：API 集成、配置校验、外部 Client Mock、Alembic 单一 head。

### tests/conftest.py

```python
import asyncio
import os
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import urlparse, urlunparse

import asyncpg
import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient

from app.core.config import ENV_FILE, get_settings
from app.infra.db.session import get_session_factory
from app.main import app

BACKEND_DIR = Path(__file__).resolve().parents[1]
TEST_DB_NAME = "app_test"


def _read_test_admin_url() -> str:
    if url := os.getenv("TEST_DATABASE_URL"):
        return url
    if ENV_FILE.exists():
        for line in ENV_FILE.read_text(encoding="utf-8").splitlines():
            if line.strip().startswith("TEST_DATABASE_URL="):
                return line.split("=", 1)[1].strip()
    raise RuntimeError("TEST_DATABASE_URL is required to run PostgreSQL integration tests")


async def _execute_admin(admin_url: str, *statements: str) -> None:
    conn = await asyncpg.connect(admin_url)
    try:
        for statement in statements:
            await conn.execute(statement)
    finally:
        await conn.close()


def _clear_app_caches() -> None:
    get_settings.cache_clear()
    get_session_factory.cache_clear()


@pytest.fixture(scope="session", autouse=True)
def test_database() -> Iterator[str]:
    admin_url = _read_test_admin_url()
    test_db_url = urlunparse(urlparse(admin_url)._replace(path=f"/{TEST_DB_NAME}"))
    drop = f"DROP DATABASE IF EXISTS {TEST_DB_NAME} WITH (FORCE)"
    asyncio.run(_execute_admin(admin_url, drop, f"CREATE DATABASE {TEST_DB_NAME}"))

    mp = pytest.MonkeyPatch()
    mp.setenv("DATABASE_URL", test_db_url)
    mp.setenv("WEATHER_API_KEY", "test-key")
    _clear_app_caches()

    alembic_cfg = Config(str(BACKEND_DIR / "alembic.ini"))
    command.upgrade(alembic_cfg, "head")

    try:
        yield test_db_url
    finally:
        _clear_app_caches()
        mp.undo()
        asyncio.run(_execute_admin(admin_url, drop))


@pytest.fixture
def client() -> Iterator[TestClient]:
    with TestClient(app) as test_client:
        yield test_client
```

- 流程固定：`DROP DATABASE IF EXISTS ... WITH (FORCE)` → `CREATE DATABASE` → `alembic upgrade head` → `yield` → `DROP ... WITH (FORCE)`。顺带验证了迁移真实可执行。
- 外部服务的密钥在 fixture 里覆盖成假值，避免误调真实服务；新增 `@lru_cache` 的工厂（如 LLM 模型、外部客户端）时同步加入 `_clear_app_caches()`。
- `TEST_DATABASE_URL` 不是 `Settings` 字段（业务代码不需要它），由 conftest 直接读取。

### API 集成测试

```python
from fastapi.testclient import TestClient


def test_create_then_read_item(client: TestClient) -> None:
    created = client.post("/api/v1/items", json={"name": "a"})
    assert created.status_code == 201

    item_id = created.json()["id"]
    assert client.get(f"/api/v1/items/{item_id}").json()["name"] == "a"
    assert client.post("/api/v1/items", json={"name": "a"}).status_code == 409


def test_missing_item_returns_404(client: TestClient) -> None:
    assert client.get("/api/v1/items/999999").status_code == 404
```

测试之间共享同一个测试库，用唯一名称（如 `uuid4().hex[:8]`）避免数据冲突，不依赖执行顺序。

### 配置校验

```python
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.core.config import Settings

ENV_EXAMPLE = Path(__file__).resolve().parents[2] / ".env.example"


def test_missing_variable_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in Settings.model_fields:
        monkeypatch.delenv(key.upper(), raising=False)
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


def test_empty_variable_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_URL", "")
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


def test_env_example_matches_settings() -> None:
    keys = {
        line.split("=", 1)[0].strip().lower()
        for line in ENV_EXAMPLE.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.startswith("#")
    }
    backend_keys = {k for k in keys if not k.startswith("vite_") and k != "test_database_url"}
    assert backend_keys == set(Settings.model_fields)
```

### 外部 Client（MockTransport）

```python
import httpx

from app.core.constants import WEATHER_API_KEY_HEADER
from app.infra.clients.weather import WeatherClient


async def test_forecast_sends_key_and_parses_response() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers[WEATHER_API_KEY_HEADER] == "test-key"
        assert request.url.path == "/v1/forecast/shanghai"
        return httpx.Response(200, json={"city": "shanghai", "temperature": 21.5})

    client = WeatherClient(
        "https://api.example.com", "test-key", transport=httpx.MockTransport(handler)
    )
    forecast = await client.forecast("shanghai")
    await client.aclose()

    assert forecast.temperature == 21.5
```

### Alembic 单一 head

```python
from pathlib import Path

from alembic.config import Config
from alembic.script import ScriptDirectory

ALEMBIC_INI = Path(__file__).resolve().parents[1] / "alembic.ini"


def test_single_head() -> None:
    script = ScriptDirectory.from_config(Config(ALEMBIC_INI))
    assert len(script.get_heads()) == 1
```

---

AI Agent、SSE 流式与 Logfire 可观测相关内容见 [ai-agent.md](ai-agent.md)。
