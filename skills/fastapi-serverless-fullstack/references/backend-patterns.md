# 后端实现模式

示例中的业务名（`Item`、`Weather`）只是占位，按实际领域替换。业务代码保持零注释，本文件中的代码也遵循这一点。

## 目录

1. pyproject.toml
2. 配置：config.py / constants.py / .env.example
3. 数据库 Session（NullPool）
4. 分层：领域异常 → Repository → Service → API
5. main.py 组装
6. 外部 HTTP 客户端（httpx 薄封装）
7. Alembic
8. 测试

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
- 不声明 `uvicorn`（`fastapi[standard]` 已含）和 `greenlet`（`sqlalchemy[asyncio]` 已含）。判断标准：代码里直接 `import` 的库要声明（如 `httpx`），只是被框架在运行期间接使用的库不声明。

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


@lru_cache
def get_settings() -> Settings:
    return Settings()
```

要点：
- `parents[3]` 从 `backend/app/core/config.py` 回到项目根，读取根 `.env`。容器里没有 `.env` 文件时，pydantic-settings 会自动改为读取真实环境变量（由部署脚本注入）。
- **每个字段都没有默认值**；`str_min_length=1` 让空字符串也校验失败。这样缺配置会在启动时立即报错。
- `extra="ignore"`：根 `.env` 可能还有前端用的 `VITE_*` 变量，后端忽略它们。
- 列表等复杂类型在 `.env` 中写 JSON：`CORS_ORIGINS=["https://app.example.com"]`。

### app/core/constants.py

固定不随环境变化的值放这里，不放 `.env`：

```python
WEATHER_FORECAST_PATH = "/v1/forecast/{city}"
WEATHER_API_KEY_HEADER = "X-Api-Key"
EXTERNAL_REQUEST_TIMEOUT_SECONDS = 10.0
MAX_ITEMS_PER_USER = 100
```

### .env.example（项目根）

只列 `Settings` 实际用到的键（外加前端的 `VITE_*`），值为占位，删掉任何不再使用的键：

```dotenv
DATABASE_URL=postgresql+asyncpg://user:password@host:5432/dbname
CORS_ORIGINS=["http://localhost:5173"]
WEATHER_API_BASE_URL=https://api.example.com
WEATHER_API_KEY=
VITE_API_BASE_URL=http://localhost:8000
```

新增配置时三处同步：`Settings` 字段、根 `.env`、`.env.example`。

## 3. 数据库 Session

### app/db/session.py

```python
from collections.abc import AsyncIterator

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.core.config import get_settings

engine = create_async_engine(get_settings().database_url, poolclass=NullPool)
SessionFactory = async_sessionmaker(engine, expire_on_commit=False)


async def get_session() -> AsyncIterator[AsyncSession]:
    async with SessionFactory.begin() as session:
        yield session
```

- `NullPool`：Serverless 实例会冻结与扩缩容，池化连接容易失效或耗尽数据库连接数。
- `SessionFactory.begin()`：请求成功自动提交、异常自动回滚，事务边界在依赖注入层，服务层不需要接触 Session。

### app/db/models.py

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

### services/exceptions.py

```python
class DomainError(Exception):
    pass


class NotFoundError(DomainError):
    pass


class ConflictError(DomainError):
    pass


class ExternalServiceError(DomainError):
    pass
```

### infra/repositories/items.py

所有查询都在这里，`api/` 和 `services/` 不直接写 SQL / ORM 查询：

```python
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import Item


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

不 import `fastapi`，只抛领域异常：

```python
from app.db.models import Item
from app.infra.repositories.items import ItemRepository
from app.services.exceptions import ConflictError, NotFoundError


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

### api/deps.py

```python
from typing import Annotated

from fastapi import Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.session import get_session
from app.infra.repositories.items import ItemRepository
from app.services.items import ItemService

SessionDep = Annotated[AsyncSession, Depends(get_session)]


def get_item_service(session: SessionDep) -> ItemService:
    return ItemService(ItemRepository(session))


ItemServiceDep = Annotated[ItemService, Depends(get_item_service)]
```

### api/errors.py

领域异常 → HTTP 状态码的唯一映射点：

```python
from fastapi import FastAPI, Request, status
from fastapi.responses import JSONResponse

from app.services.exceptions import (
    ConflictError,
    DomainError,
    ExternalServiceError,
    NotFoundError,
)

STATUS_BY_ERROR: dict[type[DomainError], int] = {
    NotFoundError: status.HTTP_404_NOT_FOUND,
    ConflictError: status.HTTP_409_CONFLICT,
    ExternalServiceError: status.HTTP_502_BAD_GATEWAY,
}


async def handle_domain_error(request: Request, exc: Exception) -> JSONResponse:
    code = next(
        (code for error, code in STATUS_BY_ERROR.items() if isinstance(exc, error)),
        status.HTTP_400_BAD_REQUEST,
    )
    return JSONResponse(status_code=code, content={"detail": str(exc)})


def register_error_handlers(app: FastAPI) -> None:
    app.add_exception_handler(DomainError, handle_domain_error)
```

### schemas/items.py 与 api/items.py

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

from app.api.deps import ItemServiceDep
from app.schemas.items import ItemCreate, ItemRead

router = APIRouter(prefix="/items", tags=["items"])


@router.get("/{item_id}")
async def read_item(item_id: int, service: ItemServiceDep) -> ItemRead:
    return ItemRead.model_validate(await service.get_item(item_id))


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_item(payload: ItemCreate, service: ItemServiceDep) -> ItemRead:
    return ItemRead.model_validate(await service.create_item(payload.name))
```

## 5. main.py

```python
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api import health, items
from app.api.errors import register_error_handlers
from app.core.config import get_settings

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=get_settings().cors_origins,
    allow_methods=["*"],
    allow_headers=["*"],
)
register_error_handlers(app)
app.include_router(health.router)
app.include_router(items.router)
```

`api/health.py` 提供部署脚本健康检查用的端点：

```python
from fastapi import APIRouter

router = APIRouter()


@router.get("/healthz")
async def healthz() -> dict[str, str]:
    return {"status": "ok"}
```

本地运行：`cd backend && uv run fastapi dev app/main.py`。

## 6. 外部 HTTP 客户端

在 `infra/clients/` 用 `httpx` 写薄封装，构造函数接收可选 `transport` 以便测试注入 `httpx.MockTransport`。不为几个接口引入重型 / 非官方 SDK。

```python
import httpx

from app.core.constants import (
    EXTERNAL_REQUEST_TIMEOUT_SECONDS,
    WEATHER_API_KEY_HEADER,
    WEATHER_FORECAST_PATH,
)
from app.schemas.weather import Forecast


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
        response = await self._client.get(WEATHER_FORECAST_PATH.format(city=city))
        response.raise_for_status()
        return Forecast.model_validate(response.json())

    async def aclose(self) -> None:
        await self._client.aclose()
```

服务层调用时捕获 `httpx.HTTPError` 并转换为 `ExternalServiceError`，让 `api/` 只面对领域异常。客户端通过 `api/deps.py` 中的 yield 依赖创建与关闭（读取 `get_settings()` 的 base_url / key）。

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
from app.db.models import Base

config = context.config
if config.config_file_name is not None:
    fileConfig(config.config_file_name)

target_metadata = Base.metadata


def run_migrations(connection: Connection) -> None:
    context.configure(connection=connection, target_metadata=target_metadata)
    with context.begin_transaction():
        context.run_migrations()


async def run_async_migrations() -> None:
    engine = create_async_engine(get_settings().database_url, poolclass=NullPool)
    async with engine.connect() as connection:
        await connection.run_sync(run_migrations)
    await engine.dispose()


asyncio.run(run_async_migrations())
```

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

## 8. 测试

`tests/` 至少覆盖：API、配置校验、外部 Client Mock、Alembic 迁移。

**测试不连接数据库。** CI 从 `APP_DOTENV` 还原的就是生产 `.env`，任何写库或 `alembic upgrade` 都会直接作用于生产库。导入 `app.main` 会创建引擎对象，但 `NullPool` 下不会建立连接，可以放心导入。

### 配置校验

```python
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.core.config import Settings

ENV_EXAMPLE = Path(__file__).resolve().parents[2] / ".env.example"


def test_missing_variable_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("DATABASE_URL", raising=False)
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


def test_empty_variable_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_URL", "")
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


def test_env_example_matches_settings() -> None:
    keys = {
        line.split("=", 1)[0].strip().lower()
        for line in ENV_EXAMPLE.read_text().splitlines()
        if line.strip() and not line.startswith("#")
    }
    backend_keys = {key for key in keys if not key.startswith("vite_")}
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

### API

用 `app.dependency_overrides` 替换服务依赖，测试路由与异常映射，不需要真实数据库：

```python
from fastapi.testclient import TestClient

from app.api.deps import get_item_service
from app.main import app
from app.services.exceptions import NotFoundError


class MissingItemService:
    async def get_item(self, item_id: int):
        raise NotFoundError(f"item {item_id} not found")


def test_missing_item_returns_404() -> None:
    app.dependency_overrides[get_item_service] = MissingItemService
    response = TestClient(app).get("/items/1")
    app.dependency_overrides.clear()

    assert response.status_code == 404
```

### Alembic 迁移（静态检查）

```python
from pathlib import Path

from alembic.config import Config
from alembic.script import ScriptDirectory

ALEMBIC_INI = Path(__file__).resolve().parents[1] / "alembic.ini"


def test_single_head() -> None:
    script = ScriptDirectory.from_config(Config(ALEMBIC_INI))
    assert len(script.get_heads()) == 1
```

迁移是否真正可执行，由 CD 中的 `alembic upgrade head` 验证；本地开发时可以自行对本地库执行。
