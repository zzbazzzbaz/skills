# 前端规范（Vue 3 + TypeScript + Vite + Vitest）

## 初始化

```bash
npm create vue@latest frontend
```

勾选 TypeScript、Vitest 以及 lint / format 工具。之后只用 `npm`（`npm install`、`npm ci`），提交 `package-lock.json`；不要使用 pnpm / yarn，也不要提交它们的锁文件。

确保 `package.json` 中有 CI 需要的五个脚本（名称与 ci.yml 一致）：

```json
{
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "type-check": "vue-tsc --build",
    "test:unit": "vitest",
    "lint": "eslint .",
    "format": "prettier --write src/ tests/",
    "format:check": "prettier --check src/ tests/"
  }
}
```

具体 lint / format 命令以脚手架生成的为准，只需保证 `lint`、`format:check`、`type-check`、`test:unit`、`build` 都存在。`format` / `format:check` 必须同时覆盖 `src/` 与 `tests/`，不要只格式化 `src/`。

## 目录职责

| 目录 | 放什么 |
|---|---|
| `src/api/` | 后端 HTTP 调用封装；组件中不直接写 `fetch` |
| `src/components/` | 单一职责 UI 组件，通过 props / emits 通信 |
| `src/composables/` | 状态管理与组合式业务逻辑（`useXxx`） |
| `src/types/` | 与后端 schema 对应的 TypeScript 类型 |
| `src/utils/` | 无副作用的纯函数 |
| `src/styles/` | 全局样式、设计变量 |
| `tests/` | Vitest 单元测试 |

组件或 composable 变大时及时拆分。业务代码同样零冗余注释，依靠命名和类型自解释。

## 配置

为保持根 `.env` 单一真源，让 Vite 从项目根读取 `.env`：

```ts
import { fileURLToPath, URL } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [vue()],
  envDir: '..',
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
})
```

- 只有 `VITE_` 前缀的变量会暴露给前端，且会被打包进静态产物，**只能放公开值**（如 `VITE_API_BASE_URL`），绝不放密钥。
- 后端 `Settings` 设置了 `extra="ignore"`，部署脚本只注入 `Settings` 字段，所以 `VITE_*` 不会影响后端，也不会被注入容器。

## API 封装

`src/api/http.ts`：

```ts
const baseUrl = import.meta.env.VITE_API_BASE_URL

export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  headers.set('Content-Type', 'application/json')

  const response = await fetch(`${baseUrl}${path}`, { ...init, headers })
  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    throw new ApiError(response.status, body.detail ?? response.statusText)
  }
  return (await response.json()) as T
}
```

`src/api/items.ts`：

```ts
import type { Item, ItemCreate } from '@/types/item'
import { request } from './http'

export const fetchItem = (id: number) => request<Item>(`/api/v1/items/${id}`)

export const createItem = (payload: ItemCreate) =>
  request<Item>('/api/v1/items', { method: 'POST', body: JSON.stringify(payload) })
```

后端返回的 `{"detail": ...}` 由 `ApiError` 统一承接，组件 / composable 根据 `status` 决定展示方式。

## Composable 示例

```ts
import { ref } from 'vue'
import { ApiError } from '@/api/http'
import { fetchItem } from '@/api/items'
import type { Item } from '@/types/item'

export function useItem() {
  const item = ref<Item | null>(null)
  const loading = ref(false)
  const error = ref<string | null>(null)

  async function load(id: number) {
    loading.value = true
    error.value = null
    try {
      item.value = await fetchItem(id)
    } catch (e) {
      error.value = e instanceof ApiError ? e.message : '网络异常'
    } finally {
      loading.value = false
    }
  }

  return { item, loading, error, load }
}
```

### 持有第三方类实例用 `shallowRef`

含 ES 私有字段（`#field`）的第三方类实例（如 `@ai-sdk/vue` 的 `Chat`）必须用 `shallowRef` 持有，不能用 `ref` / `reactive`：Vue 的深层 Proxy 会让私有字段访问抛 `TypeError`（Proxy 上读不到 `#field`）。

```ts
import { shallowRef } from 'vue'
import { Chat } from '@ai-sdk/vue'

const chat = shallowRef(new Chat({ transport }))
```

需要切换会话时整体替换 `chat.value = new Chat(...)`，而不是修改其内部属性。

## 测试

```ts
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchItem } from '@/api/items'

describe('fetchItem', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('returns parsed item', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ id: 1, name: 'a' }), { status: 200 })),
    )
    await expect(fetchItem(1)).resolves.toEqual({ id: 1, name: 'a' })
  })
})
```

## 部署

前端独立构建（`npm run build`）并托管到静态托管 / CDN，构建时提供 `VITE_API_BASE_URL`。不要把 `dist` 复制进后端镜像，也不要让 FastAPI 挂载静态文件。后端 `CORS_ORIGINS` 需包含前端的正式域名。

## 界面

保持简洁、清晰、美观：统一的间距与配色变量放在 `src/styles/`，组件样式使用 `<style scoped>`，避免为简单界面引入过重的依赖。
