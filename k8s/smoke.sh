#!/usr/bin/env bash
# Checks a running deployment from inside the cluster. Used by CI on a
# throwaway kind cluster; it restarts pods, so do not point it at a real one.
set -euo pipefail

: "${SEED_ADMIN_EMAIL:?}" "${SEED_ADMIN_PASSWORD:?}"
k() { kubectl -n panel "$@"; }
pass() { echo "ok   $1"; }
fail() { echo "FAIL $1"; k get pods; k logs -l app=backend --tail=30 --prefix || true; exit 1; }

# Runs a script with Node in a fresh pod, so that restarting the backend does
# not kill the client. The arguments are read from process.env.
client() {
  local name=$1 labels=$2 script=$3
  k run "$name" --image=panel-backend:dev --restart=Never --labels="$labels" --overrides="$(
    SCRIPT="$script" node -e '
      const env = ["SEED_ADMIN_EMAIL", "SEED_ADMIN_PASSWORD"].map((name) => ({ name, value: process.env[name] }));
      console.log(JSON.stringify({ spec: {
        securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: "RuntimeDefault" } },
        containers: [{ name: process.argv[1], image: "panel-backend:dev", env,
          command: ["node", "-e", process.env.SCRIPT],
          securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } } }],
      } }))' "$name")" >/dev/null
}
# Waits for a client pod to end, prints its output and returns its result.
finish() {
  local name=$1 end=$((SECONDS + $2)) phase=
  while [ $SECONDS -lt $end ]; do
    phase=$(k get pod "$name" -o jsonpath='{.status.phase}')
    case $phase in Succeeded | Failed) break ;; esac
    sleep 1
  done
  k logs "$name" || true
  [ "$phase" = Succeeded ] || return 1
  k delete pod "$name" --wait=false >/dev/null
}

LOGIN='
const api = async (path, { token, body } = {}) => {
  const res = await fetch("http://backend:3006" + path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const must = (ok, what, res) => { if (!ok) { console.error(what, JSON.stringify(res)); process.exit(1); } };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const signIn = async () => {
  const res = await api("/auth/login", { body: { email: process.env.SEED_ADMIN_EMAIL, password: process.env.SEED_ADMIN_PASSWORD } });
  must(res.status === 200 && res.json.token, "login", res);
  return res.json.token;
};'

client smoke-api role=smoke "$LOGIN"'
(async () => {
  const token = await signIn();
  const rpc = await api("/rpc-test", { token });
  must(rpc.status === 200 && rpc.json.response.recordId, "rpc", rpc);
  const doc = await api("/documents", { token, body: { title: "Leave policy", content: "Annual leave requests are approved by the team lead within three days." } });
  must(doc.status === 201, "document", doc);
  const hit = await api("/documents/search", { token, body: { query: "who approves annual leave" } });
  must(hit.status === 200 && hit.json.matches.length > 0, "search", hit);
})();'
finish smoke-api 60 || fail "sign-in, RabbitMQ round trip, document search"
pass "sign-in, RabbitMQ round trip, document search"

client smoke-load role=smoke '
(async () => {
  let ok = 0; const failed = []; const end = Date.now() + 40000;
  while (Date.now() < end) {
    try {
      const res = await fetch("http://backend:3006/ready", { headers: { Connection: "close" }, signal: AbortSignal.timeout(5000) });
      await res.text(); if (res.status === 200) ok++; else failed.push(res.status);
    } catch (err) { failed.push(err.cause?.code || err.name); }
    await new Promise((done) => setTimeout(done, 20));
  }
  console.log(ok + " requests served, " + failed.length + " failed", failed.slice(0, 5));
  process.exit(failed.length || ok < 200 ? 1 : 0);
})();'
k wait pod/smoke-load --for=condition=Ready --timeout=30s >/dev/null
k rollout restart deploy/backend >/dev/null
k rollout status deploy/backend --timeout=90s >/dev/null || fail "rolling restart"
finish smoke-load 60 || fail "no request lost during a rolling restart"
pass "no request lost during a rolling restart"

restarts() { k get pods -l app=backend -o jsonpath='{range .items[*]}{.metadata.name}={.status.containerStatuses[0].restartCount} {end}'; }
k wait pod -l app=backend --for=condition=Ready --timeout=60s >/dev/null 2>&1 || true
before=$(restarts)
k delete pod -l app=rabbitmq --wait >/dev/null
k rollout status deploy/rabbitmq --timeout=90s >/dev/null
client smoke-broker role=smoke "$LOGIN"'
(async () => {
  const token = await signIn();
  // Both replicas have to be back, and the Service picks one at random.
  let streak = 0, last;
  for (const end = Date.now() + 75000; Date.now() < end && streak < 10; await sleep(500)) {
    last = await api("/rpc-test", { token });
    streak = last.status === 200 ? streak + 1 : 0;
  }
  must(streak >= 10, "rpc after broker restart", last);
})();'
finish smoke-broker 90 || fail "backend reconnects after the broker is replaced"
[ "$before" = "$(restarts)" ] || fail "backend was restarted instead of reconnecting: $before -> $(restarts)"
pass "backend reconnects after the broker is replaced"

CONNECT='
const socket = require("net").connect(5432, "postgres");
const end = (open) => { console.log(open ? "open" : "blocked"); process.exit(0); };
socket.on("connect", () => end(true)); socket.on("error", () => end(false)); setTimeout(() => end(false), 5000);'
client smoke-allowed app=migrate "$CONNECT"
client smoke-denied app=frontend-probe "$CONNECT"
[ "$(finish smoke-allowed 30)" = open ] || fail "the migration job can reach PostgreSQL"
[ "$(finish smoke-denied 30)" = blocked ] || fail "other pods cannot reach PostgreSQL"
pass "only the API and the migration job can reach PostgreSQL"
