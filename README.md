# cloudflare_blocked_ips

Cloudflare Worker que exporta periódicamente las IP bloqueadas o desafiadas por el firewall de Cloudflare y las guarda en un repositorio de GitHub.

Sustituye a un GitHub Action equivalente: el mismo resultado, pero ejecutado en Cloudflare mediante un Cron Trigger.

## Qué hace

1. Consulta la API GraphQL de Cloudflare (`firewallEventsAdaptive`) y obtiene los eventos de los últimos 7 días con acción `block`, `challenge`, `managed_challenge` o `js_challenge` (máximo 10 000 eventos).
2. Genera dos archivos:
   - `blocked-ips.json`: eventos completos (acción, ASN, país, IP, fecha, origen y user agent).
   - `blocked-ips.txt`: lista de IP únicas y ordenadas, una por línea.
3. Los sube al repositorio mediante la API de GitHub (Contents API). Si el contenido no ha cambiado, no crea commit.

## Programación

El Worker se ejecuta a las **03:00 y 15:00 (hora de Madrid)**.

Los Cron Triggers de Cloudflare usan siempre UTC, y la hora de Madrid cambia entre UTC+1 (invierno) y UTC+2 (verano). Para cubrir ambos casos:

- El cron se configura en las cuatro horas posibles: `0 1,2,13,14 * * *`.
- El código comprueba la hora actual en `Europe/Madrid` y solo continúa si es `03` o `15`. En el resto de disparos termina sin hacer nada.

## Requisitos

- Cuenta de Cloudflare con una zona (dominio) activa.
- Node.js y npm.
- Un repositorio de GitHub donde guardar los archivos.

## Tokens necesarios

### Token de Cloudflare

Dashboard → My Profile → API Tokens → Create Token → Create Custom Token:

- Permisos: `Zone` → `Analytics` → `Read`.
- Zone Resources: `Include` → `Specific zone` → tu dominio.
- No filtres por IP de cliente (los Workers salen desde IP variables).

Si la consulta devuelve un error de autorización, añade `Zone` → `Firewall Services` → `Read`.

Comprobar el token:

```bash
curl -s https://api.cloudflare.com/client/v4/user/tokens/verify \
  -H "Authorization: Bearer <CF_API_TOKEN>"
```

El **Zone ID** está en el dashboard → tu dominio → Overview → columna derecha → sección API.

### Token de GitHub

Settings → Developer settings → Fine-grained tokens → Generate new token:

- Repository access: solo el repositorio de destino.
- Permisos: `Contents` → `Read and write`.

## Configuración

`Cloudflare/wrangler.jsonc`:

```jsonc
{
  "name": "cf-blocked-ips",
  "main": "src/index.js",
  "compatibility_date": "2026-12-01",
  "workers_dev": false,
  "preview_urls": false,
  "triggers": {
    "crons": ["0 1,2,13,14 * * *"]
  },
  "vars": {
    "GH_REPO": "<usuario>/<repositorio>",
    "GH_BRANCH": "main"
  },
  "observability": {
    "logs": {
      "enabled": true,
      "head_sampling_rate": 1,
      "invocation_logs": true,
      "persist": true
    },
    "traces": {
      "enabled": false,
      "head_sampling_rate": 1,
      "persist": true
    },
    "issue_detection": {
      "enabled": false
    }
  }
}
```

`workers_dev` y `preview_urls` en `false` desactivan las URL públicas del Worker. No son necesarias: el cron funciona sin ellas.

Con `logs` activado verás cada ejecución del cron en el dashboard: Worker → Observability → Logs. Útil para confirmar las 03:00 y 15:00 y ver errores `(throw new Error(...))`.

Con 4 disparos al día, el volumen de logs es mínimo, así que `head_sampling_rate: 1` (100 %) no es problema.

Los disparos de las 01:00/02:00/13:00/14:00 que no corresponden quedarán registrados como invocaciones sin más salida; es normal.

### Variables y secretos

| Nombre | Tipo | Descripción |
|---|---|---|
| `GH_REPO` | variable | Repositorio de destino, formato `usuario/repositorio` |
| `GH_BRANCH` | variable | Rama donde se hacen los commits |
| `CF_API_TOKEN` | secreto | Token de Cloudflare |
| `CF_ZONE_ID` | secreto | ID de la zona |
| `GH_TOKEN` | secreto | Token de GitHub |
| `SKIP_HOUR_CHECK` | solo local | Si vale `1`, ignora la comprobación de hora (para pruebas) |

Crear los secretos en producción:

```bash
npx wrangler login
npx wrangler secret put CF_API_TOKEN
npx wrangler secret put CF_ZONE_ID
npx wrangler secret put GH_TOKEN
npx wrangler secret list
```

## Código del Worker

`Cloudflare/src/index.js`:

```js
export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(run(env));
  },
  async fetch() {
    return new Response("ok");
  },
};

async function run(env) {
  // Solo ejecutar a las 03:00 y 15:00 hora de Madrid
  if (env.SKIP_HOUR_CHECK !== "1") {
    const h = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Madrid",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(new Date());
    if (!["03", "15"].includes(h)) return;
  }

  const end = new Date();
  const start = new Date(end.getTime() - 7 * 24 * 3600 * 1000);

  const query = `
    query BlockedIPs($zoneTag: String!, $since: Time!, $until: Time!) {
      viewer {
        zones(filter: { zoneTag: $zoneTag }) {
          firewallEventsAdaptive(
            filter: {
              datetime_geq: $since
              datetime_leq: $until
              action_in: ["block", "challenge", "managed_challenge", "js_challenge"]
            }
            limit: 10000
            orderBy: [datetime_DESC]
          ) {
            action
            clientAsn
            clientCountryName
            clientIP
            datetime
            source
            userAgent
          }
        }
      }
    }`;

  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.CF_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query,
      variables: {
        zoneTag: env.CF_ZONE_ID,
        since: start.toISOString(),
        until: end.toISOString(),
      },
    }),
  });
  const data = await res.json();
  if (data.errors) throw new Error(JSON.stringify(data.errors));

  const events = data.data.viewer.zones[0].firewallEventsAdaptive;
  const ips = [...new Set(events.map((e) => e.clientIP).filter(Boolean))].sort();

  const msg = `Actualizar IP bloqueadas: ${end.toISOString().slice(0, 10)}`;
  await putFile(env, "blocked-ips.json", JSON.stringify(events, null, 2), msg);
  await putFile(env, "blocked-ips.txt", ips.length ? ips.join("\n") + "\n" : "", msg);
}

// Codifica texto UTF-8 en base64 (requerido por la API de GitHub)
const b64 = (s) => {
  let bin = "";
  for (const x of new TextEncoder().encode(s)) bin += String.fromCharCode(x);
  return btoa(bin);
};

// Crea o actualiza un archivo en el repositorio; no hace commit si no hay cambios
async function putFile(env, path, content, message) {
  const url = `https://api.github.com/repos/${env.GH_REPO}/contents/${path}`;
  const headers = {
    Authorization: `Bearer ${env.GH_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "cf-blocked-ips-worker",
  };
  const encoded = b64(content);

  let sha;
  const cur = await fetch(`${url}?ref=${env.GH_BRANCH}`, { headers });
  if (cur.ok) {
    const j = await cur.json();
    sha = j.sha;
    if (j.content && j.content.replace(/\n/g, "") === encoded) return; // sin cambios
  }

  const put = await fetch(url, {
    method: "PUT",
    headers,
    body: JSON.stringify({ message, content: encoded, sha, branch: env.GH_BRANCH }),
  });
  if (!put.ok) throw new Error(`GitHub ${path}: ${put.status} ${await put.text()}`);
}
```

Los archivos `blocked-ips.json` y `blocked-ips.txt` se escriben en la **raíz del repositorio**, no dentro de `Cloudflare/`. Para cambiar la ubicación, modifica el `path` en las dos llamadas a `putFile` (por ejemplo, `"data/blocked-ips.txt"`).

## Desarrollo local

Todos los comandos de `npx wrangler ...` se ejecutan desde la carpeta `Cloudflare/`.

Crear `Cloudflare/.dev.vars` (no debe subirse al repositorio; comprueba que está en `.gitignore`):

```
CF_API_TOKEN=...
CF_ZONE_ID=...
GH_TOKEN=...
SKIP_HOUR_CHECK=1
```

Lanzar el Worker y disparar el cron manualmente:

```bash
npx wrangler dev --test-scheduled
# en otra terminal:
curl "http://localhost:8787/__scheduled"
```

La respuesta `200 OK` solo indica que el handler se disparó; el trabajo real corre en segundo plano. Comprueba la terminal de `wrangler dev` por si hay errores y el repositorio por los nuevos commits. Para no tocar la rama principal durante las pruebas, puedes poner temporalmente `GH_BRANCH` en una rama de prueba.

## Despliegue

```bash
npx wrangler deploy
```

Verificación:

- Dashboard → Workers & Pages → el Worker → Settings → Triggers: debe aparecer el cron.
- Observability → Logs: revisar las ejecuciones.
- Disparar el cron a mano desde el dashboard solo hará algo si la hora actual en Madrid es 03:00 o 15:00; en producción no existe `SKIP_HOUR_CHECK`.

## Migración desde GitHub Actions

1. Desplegar el Worker y dejar el Action activo mientras tanto (ambos escriben los mismos archivos).
2. Tras comprobar varias ejecuciones correctas del Worker, eliminar el workflow:

```bash
git rm .github/workflows/<workflow>.yml
git commit -m "Eliminar action, sustituido por Worker"
git push
```

## Problemas habituales

| Síntoma | Causa probable |
|---|---|
| `InvalidSymbol` en `wrangler.jsonc` | Se pegó sintaxis TOML en un archivo JSON |
| `InvalidCharacter` en `wrangler.jsonc` | Espacios o caracteres invisibles dentro de un valor. Buscar con `grep -nP '[^\x00-\x7F]' wrangler.jsonc` |
| `GitHub ...: 404` | `GH_REPO` o `GH_BRANCH` incorrectos, o el token sin acceso al repositorio |
| `GitHub ...: 401/403` | Al token de GitHub le falta `Contents: Read and write` |
| Error `authz` de GraphQL | Zone ID incorrecto o falta permiso en el token de Cloudflare |
| Sin errores ni commits (local) | Falta `SKIP_HOUR_CHECK=1` en `.dev.vars` |

## Estructura

```
.
├── Cloudflare/
│   ├── src/
│   │   └── index.js        # Lógica del Worker (handler scheduled)
│   ├── wrangler.jsonc      # Configuración y cron
│   ├── package.json        # Generado por la plantilla de Cloudflare
│   ├── .gitignore          # Debe incluir .dev.vars y node_modules
│   └── .dev.vars           # Secretos locales (no versionar)
├── blocked-ips.json        # Generado por el Worker
├── blocked-ips.txt         # Generado por el Worker
└── README.md
```
