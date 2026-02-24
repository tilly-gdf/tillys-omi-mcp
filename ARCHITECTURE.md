# Architecture: How This MCP Server Was Built

A technical deep dive into the design decisions, implementation patterns, and lessons learned building a custom MCP server for the Omi AI wearable platform.

## Motivation

The goal was to connect Claude (via Claude Code and Claude Desktop) to the full Omi platform as part of a personal knowledge management system. Omi captures conversations through a wearable pendant, processes them through speech-to-text and LLM summarization, and stores everything in its backend. The MCP server bridges Claude to that data.

Two problems made a custom server necessary:

### Problem 1: SSE and Firewalls

Omi's official MCP uses SSE (Server-Sent Events) transport - a persistent long-lived HTTP connection. On Windows, the OS treats persistent connections as potential listening ports and prompts "Allow Node.js through Windows Firewall?" On a work-managed device with security policies, this is a hard blocker.

The fix: **stdio transport**. The MCP client (Claude) spawns the server as a child process. Communication happens over stdin/stdout. All API calls are standard outbound HTTPS request/response cycles - identical network behavior to any REST client. No persistent connections, no listeners, no firewall prompts.

### Problem 2: Two API Surfaces

Omi has two distinct API layers:

| API | Auth | Access |
|-----|------|--------|
| **Developer API** (`/v1/dev/user/*`) | Bearer API key (`omi_dev_xxx`) | CRUD on memories, conversations, action items, goals |
| **Internal API** (`/v1/*`) | Firebase ID token | Transcript editing, speaker assignment, conversation lifecycle, app management, search, merge |

The official MCP only exposes the Developer API. Critical capabilities like fixing transcription errors, assigning speakers to segments, finding stuck conversations, and managing apps/templates are Internal API only.

Building a custom server meant we could support **both auth methods on a single server** - one process, one config entry, full platform access.

## Design Decisions

### Zero Dependencies

The server is a single JavaScript file with zero npm packages. Node.js 24+ includes built-in `fetch()`, which is all you need for HTTPS requests. No package.json, no node_modules, no dependency management.

This was deliberate:
- **Simpler distribution** - copy one file, run it
- **No supply chain risk** - no transitive dependencies to audit
- **No version conflicts** - works on any Node.js 24+ installation
- **Easier to read** - everything is in one file, no framework abstractions

### Single File Architecture

All 1,500+ lines live in one file. The structure follows a clear top-to-bottom flow:

```
Config & Constants (lines 1-95)
  ↓
Tool Definitions - JSON schemas (lines 97-939)
  ↓
API Helpers - omiRequest() and omiInternalRequest() (lines 941-1018)
  ↓
Tool Handlers - one function per tool (lines 1020-1355)
  ↓
Tool Router - switch statement mapping names to handlers (lines 1357-1410)
  ↓
MCP Message Handler - JSON-RPC dispatch (lines 1412-1484)
  ↓
stdio Transport - stdin parsing, stdout writing (lines 1486-1522)
```

A developer can read it top to bottom and understand the entire system. No jumping between files, no hidden abstractions.

### Dual Auth on One Server

Rather than running two separate MCP servers (one for each API), a single server handles both:

```
┌──────────────────────────────────────────┐
│         Omi MCP Server (stdio)           │
│                                          │
│  omiRequest()           omiInternalReq() │
│  Bearer omi_dev_xxx     Bearer <id_tok>  │
│  ↓                      ↓                │
│  Developer API          Internal API     │
│  /v1/dev/user/*         /v1/*            │
└──────────────────────────────────────────┘
```

Two helper functions (`omiRequest` and `omiInternalRequest`) encapsulate the auth difference. Tool handlers call whichever is appropriate. The MCP client doesn't know or care - it just calls tools by name.

## MCP Protocol Implementation

### Transport: stdio with Newline-Delimited JSON

```
Claude (MCP client)
  ↕ stdin/stdout (newline-delimited JSON)
omi-mcp-server.js (child process)
  → HTTPS to api.omi.me
  → HTTPS to securetoken.googleapis.com
```

Messages are JSON-RPC 2.0 objects separated by newlines. The server reads from stdin, parses each line as JSON, processes it, and writes the response to stdout.

**Critical gotcha:** Some MCP implementations expect Content-Length headers (like the Language Server Protocol). Claude's MCP uses newline-delimited framing instead. The server parses by splitting on `\n`, not by reading Content-Length values.

```javascript
// stdin parsing - split on newlines, parse each line as JSON
process.stdin.on("data", async (chunk) => {
  inputBuffer += chunk;
  let newlineIdx;
  while ((newlineIdx = inputBuffer.indexOf("\n")) !== -1) {
    const line = inputBuffer.substring(0, newlineIdx).trim();
    inputBuffer = inputBuffer.substring(newlineIdx + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    const response = await handleMessage(message);
    if (response) sendMessage(response);
  }
});
```

### Protocol Handshake

The MCP lifecycle starts with an `initialize` request:

```json
← { "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { ... } }
→ { "jsonrpc": "2.0", "id": 1, "result": { "protocolVersion": "2025-11-25", "capabilities": { "tools": {} }, "serverInfo": { "name": "omi-local", "version": "3.0.0" } } }
← { "jsonrpc": "2.0", "method": "notifications/initialized" }
```

Then the client discovers available tools via `tools/list` and invokes them via `tools/call`.

### Tool Schema Pattern

Each tool is defined with a JSON Schema `inputSchema`. The pattern is consistent across all 38 tools:

```javascript
{
  name: "tool_name",
  description: "What this tool does and when to use it.",
  inputSchema: {
    type: "object",
    properties: {
      required_param: { type: "string", description: "..." },
      optional_param: { type: "number", description: "..." }
    },
    required: ["required_param"]
  }
}
```

Tool descriptions are written for the LLM, not humans - they explain **when** to use the tool, not just what it does. For example, `get_conversations_by_status` explains that `get_conversations` only returns completed conversations and that this tool is needed for other states.

## Firebase Auth: Token Refresh

The Internal API requires a Firebase ID token (short-lived, 1-hour TTL). The server manages this transparently:

1. **First call**: Exchange the stored refresh token for an ID token via Google's secure token service
2. **Subsequent calls**: Return the cached ID token
3. **Near expiry** (within 5 minutes): Auto-refresh before the next call
4. **Token failure**: Throw a descriptive error pointing to setup docs

```javascript
async function getFirebaseIdToken() {
  // Return cached token if still valid (with 5-min buffer)
  if (firebaseIdToken && Date.now() < firebaseTokenExpiry - 300000) {
    return firebaseIdToken;
  }
  // Exchange refresh token for new ID token
  const response = await fetch(
    `https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant_type=refresh_token&refresh_token=${FIREBASE_REFRESH_TOKEN}`
    }
  );
  const data = await response.json();
  firebaseIdToken = data.id_token;
  firebaseTokenExpiry = Date.now() + (parseInt(data.expires_in, 10) * 1000);
  return firebaseIdToken;
}
```

**Gotcha:** The token refresh body is **form-encoded** (`application/x-www-form-urlencoded`), not JSON. This is a Google secure token service requirement that trips people up.

## Version Evolution

The server was built incrementally, starting small and expanding as needs grew:

### v1.0 - Proof of Concept (4 tools)
Basic read operations to validate the MCP pattern works:
- `get_memories` - read memories
- `create_memory` - write a memory
- `get_conversations` - list conversations
- `get_action_items` - list action items

This proved the concept: stdio transport works, API key auth works, Claude can call tools and get results. Shipped in a day.

### v2.1 - Dual Auth (6 tools)
Added the capability that the official MCP can't do:
- `edit_segment_text` - fix transcription errors in place
- `assign_segments` - assign speakers to transcript segments

This required implementing Firebase Auth - token refresh, cached ID tokens, a second request helper function. The hardest part was discovering that Omi's production Firebase project uses a different API key than the one in their GitHub repo.

### v3.0 - Full Platform (38 tools)
Expanded to cover the complete Omi API surface:
- Full CRUD on all Developer API resources (memories, conversations, action items, goals)
- Conversation lifecycle management (status queries, processing stuck conversations, reprocessing)
- Search and merge capabilities
- App/template management
- People/speaker profile management

Each version was deployed and used in production before building the next. Real usage surfaced what tools were actually needed vs what seemed theoretically useful.

## Lessons Learned

### 1. Newline-Delimited, Not Content-Length
The MCP protocol uses newline-delimited JSON framing, not the Content-Length headers used by LSP. Getting this wrong means the server silently fails to parse messages.

### 2. Case-Sensitive API Keys
Omi's developer API keys start with `omi_dev_` (lowercase). Using `Omi_dev_` or `OMI_DEV_` in the actual key value causes silent auth failures.

### 3. Two Firebase Projects
Omi runs separate Firebase projects for dev and production. The API key in the public GitHub repo belongs to `based-hardware-dev`. Production users need the production project key. Mixing them produces `PROJECT_NUMBER_MISMATCH` - a confusing error that doesn't mention Firebase projects at all.

### 4. Dev API vs Internal API Endpoint Paths
Developer API endpoints live under `/v1/dev/user/...`. Internal API endpoints live under `/v1/...`. Using the wrong path prefix returns 404s that look like the endpoint doesn't exist.

### 5. Form-Encoded Token Refresh
Google's secure token service expects `application/x-www-form-urlencoded` for the refresh request body. Sending JSON (the natural instinct) returns a cryptic error.

### 6. Start Small, Ship, Expand
v1.0 was 4 tools and proved the pattern. v3.0 is 38 tools built on that validated foundation. Each version was used in production before the next was built. The incremental approach meant every tool was tested by real usage, not theoretical completeness.

## Omi Platform References

- [Developer API Docs](https://docs.omi.me/doc/developer/api/overview)
- [Omi GitHub (open source)](https://github.com/BasedHardware/omi)
- [MCP Specification](https://modelcontextprotocol.io)
