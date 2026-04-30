# Website Workspace

This repo is split into:

- `backend/` for the Express API and website generation server
- `frontend/` for the Next.js management UI

Node runtime target: `24.x` (see [`.nvmrc`](C:/Users/Vladimir%20Tivanski/Documents/code/website/.nvmrc)).

Run the stack from the repo root:

```powershell
$env:OPENAI_API_KEY="your_api_key_here"
docker compose up --build
```

Services:

- API: `http://127.0.0.1:3000`
- UI: `http://127.0.0.1:3001`
