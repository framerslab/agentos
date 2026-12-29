---
title: What Your Host Secures
description: "What AgentOS leaves to your application: who its users are, who may call its HTTP server, and where code you don't trust runs."
---

# What Your Host Secures

AgentOS runs inside your application. It keeps one user's memory, sessions and conversations apart from another's, and it checks a key on its HTTP server when you give it one. It can't know who is really on the other end, or how much you trust the code an agent writes. This page is the list of what we leave to your application, and what each setting does.

## Who the user is

AgentOS takes `userId` as you send it. Sign your users in first, and take the id from your own session. Never pass on an id that came in the body of a request from a browser.

A session and a conversation belong to the first named user who opens them, and nobody else can continue them. That check compares ids, so it is only as good as the id you pass. The rules, and the setting for group chats, are in [Getting a GMI](../GMI.md#getting-a-gmi). For what memory keeps about a person, and what you owe them, see [Your Duties as the Controller](./MEMORY_HOST_DUTIES.md).

## Who may call the server

`AgentOSServer` puts one runtime behind HTTP: `POST /api/agentos/chat`, `GET /api/agentos/personas` and `GET /health`.

| `apiKey` | Who can use chat and personas |
|---|---|
| Set | Whoever sends it, as `Authorization: Bearer <key>` or `X-API-Key`. Anybody else gets a 401. |
| Not set | This machine alone. The server listens on 127.0.0.1, answers 403 to pages of other sites, and won't start on any other address. |
| Blank | Nobody. The server doesn't start, so a missing environment variable never opens it. |

- **The key says which application is calling, not which person.** The `userId` in a request is taken as sent, so anyone with the key can act as any user. Keep it in a backend with its own user login. Never put it in a browser or a mobile app.
- **`allowUnauthenticated: true`** lets a server with no key listen beyond this machine. Use it only when something in front of the server checks who is calling.
- **`corsOrigin`** names the sites whose pages may call the server. Left out, only pages served from this machine may.
- **Extension routes are outside the key.** A webhook's sender can't hold it, so each handler has to check its own caller, by the sender's signature for one. [The channel adapters that take webhooks](../features/CHANNELS.md) do that once they have what each platform's check needs: its key or its audience, the request's headers, and for some the raw body or the address the platform called. The guide lists it for each. If you use no HTTP extensions, set `dispatchExtensionHandlers: false`.
- `/health` is always open. It says the server is up and nothing more.

## Where code you don't trust runs

`CodeSandbox` runs code in three ways, and none of them is a security boundary. Run code you don't trust in a container or a virtual machine.

| Language | Where it runs | What the settings do |
|---|---|---|
| JavaScript | In your process, in a `node:vm` context with no `process`, `require` or `globalThis` | Node's own documentation says `node:vm` is not a security mechanism. |
| Python | In a `python3` process, as the user your application runs as | `allowFilesystem: false` and `allowNetwork: false` block the usual modules. They stop accidents, and code that tries to get around them can. |
| Shell | In a shell process, as the user your application runs as | `allowFilesystem` changes nothing. `allowNetwork: false` sets proxy variables, which a program can ignore. |

A Python or shell process gets a short list of your variables (`PATH`, home, locale, time zone, temp folder, and a few that Windows needs to start a program) and whatever you pass in `envVars`. The rest of your environment stays out of it, API keys included, so pass a secret only when the code needs it.

An agent that writes its own tools can run them in a separate QuickJS instance instead of `node:vm`. [Emergent Capabilities](../architecture/EMERGENT_CAPABILITIES.md) compares the two.

## Addresses a person gives you

`Memory.ingest(url)` reads `http:` and `https:` addresses on their usual ports. It refuses an address that isn't public, on every redirect too, and it stops at 25 MB or 30 seconds. If you fetch pages in your own tools, check addresses there as well.

## If you find a hole

Please don't open a public issue. Our [security policy](https://github.com/framerslab/agentos/security/policy) has the private form and an email address.
