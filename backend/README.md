# Website Server

This service exposes an Express API for creating, updating, deleting, listing, starting, and viewing generated Next.js websites. The repo also includes a separate Next.js management UI in `../frontend`.

## Setup

Set the required environment variables before starting the API server:

```powershell
$env:OPENAI_API_KEY="your_api_key_here"
$env:PORT="3000"
$env:HOST="127.0.0.1"
$env:WEBSITE_PORT_START="3100"
$env:CODEX_MODEL="gpt-5.4-nano"
```

Start the API server from `backend/`:

```powershell
npm start
```

## Docker

Build and run both the API server and the management UI:

```powershell
docker compose up --build
```

The compose stack starts:

- the API server on `http://127.0.0.1:3000`
- the management UI on `http://127.0.0.1:3001`
- generated website previews on ports `3100-3299`

Set `OPENAI_API_KEY` in your shell or compose environment before starting the stack.
For local development, you can also set `CODEX_MODEL` to a cheaper model such as `gpt-5.4-nano`.
The backend container installs and preconfigures the `playwright` MCP server so Codex can run browser checks during create and update flows.

## Endpoints

`GET /websites`

- List all generated websites in the workspace root.

`POST /websites`

- Create a new website, then apply a prompt.

```json
{
  "name": "acme-site",
  "prompt": "Build a landing page for a design agency."
}
```

`POST /websites/:name/update`

- Apply a prompt to an existing website.

```json
{
  "prompt": "Add a pricing section and FAQ."
}
```

`DELETE /websites/:name`

- Delete a generated website and stop any running dev server for it.

`POST /websites/:name/start`

- Start the selected website with `next dev` on an available port.

`GET /websites/:name/view`

- Start the selected website if needed, then redirect to the running app.

`GET /websites/:name/view/<path>`

- Redirect to a specific path within the running app.
