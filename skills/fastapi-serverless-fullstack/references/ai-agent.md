# AI Agent 规范（Pydantic AI + SSE 流式 + Logfire on FC 3.0）

仅当项目包含 LLM Agent / 流式对话时读取。本文件是在基础规范之上的增量：分层、配置、数据库、测试、部署仍以 SKILL.md 与其他参考文件为准。示例中的业务名（`tutor`、`sandbox`）只是占位。

## 目录

1. 依赖与目录
2. Agent、模型与提示词
3. 服务层接入（dispatch_request）
4. SSE 断连取消与宽限窗口（detached-run 模式）
5. 会话并发与外部资源懒创建
6. 可观测：职责分离与双重降噪
7. FC 3.0 刷盘：两层兜底
8. 测试
9. 前端
10. 检查清单

---

## 1. 依赖与目录

```bash
uv add "pydantic-ai-slim[openai,ui,logfire]"
```

按实际用到的 provider / 能力选择 extra，不要装全量 `pydantic-ai`。

```text
backend/app/
├── agent/
│   ├── agents.py          # @lru_cache 的 get_xxx_agent()
│   ├── common.py          # @lru_cache 的模型、外部客户端工厂
│   ├── prompts/
│   │   ├── loader.py      # 读取 .md 提示词，带 PROMPT_VERSION
│   │   └── tutor.md
│   └── tools/             # Agent 工具函数
├── core/streaming.py      # detach_streaming_response（第 4 节）
├── api/health.py          # /healthz + /pre-stop（第 7 节）
└── schemas/               # 工具入参 / 返回值、output_type、HITL 交互结构
```

- `agent/` 只被 `services/` 调用，不反向 import `services/`、`api/`。
- **结构化数据契约放 `schemas/`**：工具的入参 / 返回模型、Agent `output_type`、人机交互（HITL）结构都是跨层流转的数据，与 API DTO 一样属于横切层。
- **工具函数的 docstring 与 `Field(description=...)` 是给 LLM 看的工具说明，必须写**，不属于「冗余注释」。
- LLM 的 `base_url` / `api_key` / `model_id`、`LOGFIRE_TOKEN` 等走根 `.env` + `Settings`（零默认值）；提示词版本、超时、沙箱模板等固定值写成所在文件顶部常量。

## 2. Agent、模型与提示词

模型、外部客户端、Agent 全部用 `@lru_cache` 工厂懒加载，**不在模块 import 时实例化**——这样 import 不需要真实配置，测试也能清缓存后替换：

```python
from functools import lru_cache

from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.openai import OpenAIProvider

from app.core.config import get_settings


@lru_cache
def get_chat_model() -> OpenAIChatModel:
    settings = get_settings()
    provider = OpenAIProvider(base_url=settings.llm_base_url, api_key=settings.llm_api_key)
    return OpenAIChatModel(settings.llm_model_id, provider=provider)
```

```python
from functools import lru_cache

from pydantic_ai import Agent

from app.agent.common import get_chat_model
from app.agent.prompts.loader import get_tutor_prompt
from app.agent.tools.quiz import ask_quiz


@lru_cache
def get_tutor_agent() -> Agent[None, str]:
    return Agent(
        name="tutor",
        model=get_chat_model(),
        instructions=get_tutor_prompt(),
        tools=[ask_quiz],
    )
```

提示词放 `.md` 文件，不写在 Python 字符串里；带版本号，随 metadata 上报，方便在 Logfire 中按版本对比：

```python
from functools import lru_cache
from pathlib import Path

PROMPT_VERSION = "v1.0"
PROMPTS_DIR = Path(__file__).resolve().parent


@lru_cache
def get_tutor_prompt() -> str:
    return (PROMPTS_DIR / "tutor.md").read_text(encoding="utf-8").strip()
```

## 3. 服务层接入（dispatch_request）

流式对话用 UI 适配器（如 `VercelAIAdapter.dispatch_request`）直接处理 `Request` 并返回流式 `Response`。会话历史与步骤持久化交给框架的 Store（`PostgresConversationStore` / `PostgresStepStore`），它们需要 `asyncpg.Pool`，用 backend-patterns.md 第 3 节的按请求临时池 `get_pg_pool()` 在 `api/deps/common.py` 组装：

```python
PgPoolDep = Annotated[asyncpg.Pool, Depends(get_pg_pool)]


def get_conversation_store(pool: PgPoolDep) -> ConversationStore:
    return PostgresConversationStore(pool=pool)


ConversationStoreDep = Annotated[ConversationStore, Depends(get_conversation_store)]
```

服务层：

```python
CHAT_RUN_TIMEOUT_SECONDS = 120.0


async def stream_chat(
    self, user_id: UUID, project_id: UUID, conversation_id: str, request: Request
) -> Response:
    await self._require_project(user_id, project_id)
    if not await self._projects.try_lock(conversation_id):
        raise ConflictError(f"conversation {conversation_id} is busy")

    scope = str(project_id)
    token = CancellationToken()

    async def on_cancel(cancelled: RunCancelled) -> None:
        if cancelled.conversation is not None:
            await self._conversation_store.save(cancelled.conversation, scope=scope)

    response = await VercelAIAdapter.dispatch_request(
        request,
        agent=get_tutor_agent(),
        conversation_id=conversation_id,
        conversation_store=self._conversation_store,
        conversation_scope=scope,
        cancellation_token=token,
        timeout=CHAT_RUN_TIMEOUT_SECONDS,
        on_cancel=on_cancel,
        metadata={
            "user_id": str(user_id),
            "project_id": scope,
            "conversation_id": conversation_id,
            "prompt_version": PROMPT_VERSION,
        },
    )
    return detach_streaming_response(response, token)
```

- **分层例外**：适配器本身以 `Request` / `Response` 为接口，所以流式接口的 service 方法与 `core/streaming.py` 是「`services/`、`core/` 不 import `fastapi`」规则的**唯一例外**；同一个 service 的其他方法、其他模块仍保持零 `fastapi` 依赖。
- 会话归属校验（`_require_project`）与并发锁（`try_lock`）都在调用适配器**之前**完成，失败直接抛 `AppError` 子类。
- `metadata` 携带业务维度，Logfire 中可按用户 / 项目 / 会话 / 提示词版本检索。

## 4. SSE 断连取消与宽限窗口（detached-run 模式）

- 客户端断连（点「停止」、关页面、断网）时，Starlette 通过 anyio CancelScope 直接中断响应生成器，上游 Agent 只会收到外部 `CancelledError`，不会触发一等取消（`on_cancel`），半截回复无法落库。
- **不要**自己并发轮询 `request.is_disconnected()`——它会与 Starlette 竞争 ASGI `receive()`。
- 正确做法：把上游流放进独立 `asyncio.Task`（producer），经 `asyncio.Queue` 转发给响应生成器（consumer）。consumer 被打断时在 `finally` 中触发取消令牌，用 `anyio.CancelScope(shield=True, deadline=...)` 给几秒宽限，等待 producer 执行完 `on_cancel` 落库；超时再强杀兜底；最后执行带超时的 `force_flush()`。全部发生在 FC 冻结与临时连接池关闭之前。

### app/core/streaming.py

```python
import asyncio
from collections.abc import AsyncIterable, AsyncIterator
from contextlib import suppress
from typing import Any

import anyio
import logfire
from fastapi import Response
from fastapi.responses import StreamingResponse
from pydantic_ai import CancellationToken

CANCEL_GRACE_SECONDS = 3.0
FLUSH_TIMEOUT_MS = 2000
_STREAM_END = object()


async def _flush_logfire() -> None:
    deadline = anyio.current_time() + FLUSH_TIMEOUT_MS / 1000 + 0.5
    with anyio.CancelScope(shield=True, deadline=deadline), suppress(Exception):
        await asyncio.to_thread(logfire.force_flush, FLUSH_TIMEOUT_MS)


async def _detach_stream(
    stream: AsyncIterable[Any], token: CancellationToken, grace_seconds: float
) -> AsyncIterator[Any]:
    queue: asyncio.Queue[Any] = asyncio.Queue()

    async def producer() -> None:
        try:
            async for chunk in stream:
                await queue.put(chunk)
        finally:
            await queue.put(_STREAM_END)

    task = asyncio.create_task(producer())
    try:
        while (item := await queue.get()) is not _STREAM_END:
            yield item
    finally:
        if not task.done():
            token.cancel()
            with anyio.CancelScope(shield=True, deadline=anyio.current_time() + grace_seconds):
                with suppress(asyncio.CancelledError):
                    await task
            if not task.done():
                task.cancel()
                with anyio.CancelScope(shield=True), suppress(asyncio.CancelledError):
                    await task
        await _flush_logfire()


def detach_streaming_response(
    response: Response, token: CancellationToken, *, grace_seconds: float = CANCEL_GRACE_SECONDS
) -> Response:
    if not isinstance(response, StreamingResponse):
        return response
    return StreamingResponse(
        _detach_stream(response.body_iterator, token, grace_seconds),
        status_code=response.status_code,
        headers=dict(response.headers),
        media_type=response.media_type,
        background=response.background,
    )
```

- 宽限期要短于 FC 函数超时，也要考虑 `get_pg_pool()` 会在响应结束后关闭——`on_cancel` 落库必须在宽限期内完成。
- 正常结束时 producer 已完成，`finally` 只执行刷盘。

## 5. 会话并发与外部资源懒创建

FC 多实例下进程内锁无效，直接复用 backend-patterns.md 第 8 节的纯 PG 方案，不引入 Redis：

- **同一会话禁止并发发送**：请求主事务中 `pg_try_advisory_xact_lock(hashtext(conversation_id))`，拿不到即 409。SSE 断连导致事务回滚时锁自动释放。
- **沙箱等昂贵外部资源懒创建**：Repository 内独立短事务 `SELECT ... FOR UPDATE` + 双重检查；服务层探测到旧资源已失效（如沙箱过期连不上）时传入 `stale_id` 触发重建。不要把行锁绑在整段对话的长事务上。

## 6. 可观测：职责分离与双重降噪

- **Logfire 只采集 Agent 链路**：`logfire.instrument_pydantic_ai()` + `dispatch_request(metadata=...)`。
- **普通后端请求日志交给阿里云 SLS**（部署脚本配置 `log_config`），不启用全量 FastAPI HTTP 自动采集。
- **降噪一：路由白名单**——`FastAPI(telemetry={"exclude": ...})` 只追踪核心流式 / Agent 接口，其余 CRUD 与 `/healthz` 全部排除。
- **降噪二：Head Sampler**——底层客户端 / 沙箱产生的高频 `CLIENT` HTTP 子 Span，按 `server.address` 后缀直接 `Decision.DROP`。Sampler 必须有纯单元测试。

### main.py 中的配置

```python
from collections.abc import AsyncGenerator, MutableMapping, Sequence
from contextlib import asynccontextmanager
from typing import Any

import logfire
from fastapi import FastAPI
from opentelemetry.context import Context
from opentelemetry.sdk.trace.sampling import Decision, Sampler, SamplingResult
from opentelemetry.trace import Link, SpanKind, TraceState
from opentelemetry.util.types import Attributes

from app.core.config import get_settings

TRACED_ENDPOINTS: tuple[tuple[str, str], ...] = (("POST", "/chat"),)


def should_exclude_telemetry(scope: MutableMapping[str, Any]) -> bool:
    if scope.get("type") != "http":
        return True
    method, path = scope.get("method", ""), scope.get("path", "")
    return not any(method == m and path.endswith(s) for m, s in TRACED_ENDPOINTS)


class ExcludeHostSampler(Sampler):
    def __init__(self, excluded_host_suffix: str) -> None:
        self._suffix = excluded_host_suffix

    def should_sample(
        self,
        parent_context: Context | None,
        trace_id: int,
        name: str,
        kind: SpanKind | None = None,
        attributes: Attributes = None,
        links: Sequence[Link] | None = None,
        trace_state: TraceState | None = None,
    ) -> SamplingResult:
        if kind == SpanKind.CLIENT and attributes:
            host = attributes.get("server.address")
            if isinstance(host, str) and host.endswith(self._suffix):
                return SamplingResult(Decision.DROP)
        return SamplingResult(Decision.RECORD_AND_SAMPLE)

    def get_description(self) -> str:
        return f"ExcludeHostSampler({self._suffix})"


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncGenerator[None]:
    settings = get_settings()
    logfire.configure(
        token=settings.logfire_token,
        service_name="app",
        sampling=logfire.SamplingOptions(head=ExcludeHostSampler(settings.sandbox_domain)),
    )
    logfire.instrument_pydantic_ai()
    yield
    logfire.force_flush()


app = FastAPI(lifespan=lifespan, telemetry={"exclude": should_exclude_telemetry})
```

## 7. FC 3.0 刷盘：两层兜底（实测结论）

- FC 3.0 **已移除 `PreFreeze` 回调**（`alibabacloud_fc20230330.models.InstanceLifecycleConfig` 只剩 `initializer` 与 `pre_stop`），但请求结束后实例 CPU 仍会立即冻结；`PreStop` 只在实例缩容销毁前触发。BatchSpanProcessor 缓冲里的 Span 如果不主动刷，可能长时间卡住或丢失。
- **第一层**：SSE 响应结束 / 取消收尾的 `finally` 中（HTTP 最终包未关闭、CPU 未冻结前）执行带短超时的 `logfire.force_flush()`（第 4 节 `_flush_logfire`），保证单次对话结束即上报。
- **第二层**：`api/health.py` 暴露 `GET /pre-stop`，`deploy_serverless.py` 配置 `InstanceLifecycleConfig(pre_stop=LifecycleHook(handler="pre-stop", timeout=10))`（见 deploy-and-cicd.md 第 8 节），实例销毁前兜底刷出残留缓冲。它只是一个普通 HTTP 端点，迁移到普通服务器时零侵入。

```python
@router.get("/pre-stop")
async def pre_stop() -> dict[str, str]:
    await asyncio.to_thread(logfire.force_flush)
    return {"status": "ok"}
```

## 8. 测试

在 backend-patterns.md 第 9 节真 PG 集成测试的基础上：

- **LLM 用替身**：Pydantic AI 原生 `TestModel` / `FunctionModel` + `agent.override(model=...)`，不消耗 Token、结果确定。需要模拟慢流或工具调用（测断连、HITL）时用 `FunctionModel(stream_function=...)`。
- **conftest 覆盖并清缓存**：LLM / Logfire / 沙箱等密钥设为假值，`LOGFIRE_SEND_TO_LOGFIRE=false`；`get_chat_model`、`get_tutor_agent` 等 `@lru_cache` 工厂加入 `_clear_app_caches()`。
- **外部沙箱等资源**：用 `monkeypatch` 替换服务里的懒创建方法，不真实创建。
- Sampler、路由白名单函数写纯单元测试；`/pre-stop` 写一个返回 200 的测试。

```python
from pydantic_ai.models.test import TestModel

from app.agent.agents import get_tutor_agent


def test_chat_streams_reply(client, auth_headers, conversation_url) -> None:
    reply = "如果只有两次握手会发生什么？"
    with get_tutor_agent().override(model=TestModel(call_tools=[], custom_output_text=reply)):
        resp = client.post(
            f"{conversation_url}/chat",
            json={
                "trigger": "submit-message",
                "messages": [
                    {"id": "m1", "role": "user", "parts": [{"type": "text", "text": "为什么三次握手？"}]}
                ],
            },
            headers=auth_headers,
        )

    assert resp.status_code == 200
    assert "text/event-stream" in resp.headers["content-type"]
```

```python
def test_exclude_host_sampler() -> None:
    sampler = ExcludeHostSampler("sandbox.example.com")
    dropped = sampler.should_sample(
        None, 1, "POST", kind=SpanKind.CLIENT, attributes={"server.address": "x.sandbox.example.com"}
    )
    kept = sampler.should_sample(
        None, 1, "chat", kind=SpanKind.CLIENT, attributes={"server.address": "api.llm.com"}
    )
    assert dropped.decision == Decision.DROP
    assert kept.decision == Decision.RECORD_AND_SAMPLE
```

## 9. 前端

- 使用 `@ai-sdk/vue` 的 `Chat` 等含 ES 私有字段（`#field`）的第三方类实例时，**必须用 `shallowRef` 持有**，不能用 `ref` / `reactive`（Vue 深层 Proxy 会破坏私有字段访问），见 frontend.md。
- 切换会话时整体替换 `chat.value = new Chat(...)`；鉴权 Header 通过 transport 配置注入，仍走 `src/api/` 封装的 base URL。

## 10. 检查清单

- [ ] `agent/` 只被 `services/` 调用；工具入参 / 返回值、`output_type`、HITL 结构在 `schemas/`
- [ ] 模型、Agent、外部客户端都是 `@lru_cache` 工厂，import 时不实例化；提示词在 `.md` 且带 `PROMPT_VERSION`
- [ ] Store 使用按请求的 `get_pg_pool()`，没有全局 asyncpg 池
- [ ] 流式接口用 detach-run 封装（独立 Task + Queue + shield 宽限 + 强杀兜底），没有轮询 `request.is_disconnected()`
- [ ] 同一会话并发用 advisory lock 返回 409；外部资源懒创建用独立短事务 `FOR UPDATE`
- [ ] Logfire 只采 Agent 链路；有 `telemetry={"exclude": ...}` 白名单与 Head Sampler，且 Sampler 有单元测试
- [ ] SSE 收尾 `finally` 中带超时 `force_flush()`；有 `GET /pre-stop` 且部署脚本配置了 `preStop`
- [ ] 测试用 `TestModel` / `FunctionModel` + `agent.override`，不调用真实 LLM、不上报 Logfire
- [ ] 前端 `Chat` 实例用 `shallowRef`
