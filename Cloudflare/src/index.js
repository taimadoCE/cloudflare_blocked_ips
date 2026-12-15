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
