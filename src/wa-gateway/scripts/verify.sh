#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$ROOT/bin/wa-gateway"
PORT="47893"
ADDR="127.0.0.1:$PORT"
FIXTURE="$(mktemp -d /tmp/wa-gateway-verify-XXXXXX)"
GW_PID=""

cleanup() {
	if [[ -n "$GW_PID" ]]; then
		kill "$GW_PID" 2>/dev/null || true
		wait "$GW_PID" 2>/dev/null || true
	fi
}
trap cleanup EXIT

if [[ ! -x "$BIN" ]]; then
	echo "Building $BIN..."
	(cd "$ROOT" && mise exec -- go build -o "$BIN" ./cmd/wa-gateway)
fi

echo "==> 1. Negative startup guard checks"
if "$BIN" --addr "0.0.0.0:$PORT" --container "$FIXTURE" 2>/dev/null; then
	echo "FAIL: accepted non-loopback bind" >&2
	exit 1
fi
echo "OK: rejected 0.0.0.0 bind"

if "$BIN" --addr "$ADDR" --allow-fake-presence-for-test 2>/dev/null; then
	echo "FAIL: accepted --allow-fake-presence-for-test on default real WhatsApp container" >&2
	exit 1
fi
echo "OK: rejected fake presence on real container path"

echo "==> 2. Generate synthetic WAL ChatStorage + ContactsV2 + LID + spoken .opus voice note"
mkdir -p "$FIXTURE/Message/Media/447700900123@s.whatsapp.net"
AIFF="$FIXTURE/spoken.aiff"
OPUS="$FIXTURE/Message/Media/447700900123@s.whatsapp.net/voice1.opus"
say -o "$AIFF" "Please send the quarterly invoice before Friday afternoon"
ffmpeg -y -hide_banner -loglevel error -i "$AIFF" -c:a libopus "$OPUS"

sqlite3 "$FIXTURE/ContactsV2.sqlite" <<'SQL'
PRAGMA journal_mode=WAL;
CREATE TABLE ZWAADDRESSBOOKCONTACT (
  Z_PK INTEGER PRIMARY KEY,
  ZWHATSAPPID TEXT,
  ZPHONENUMBER TEXT,
  ZFULLNAME TEXT,
  ZGIVENNAME TEXT,
  ZBUSINESSNAME TEXT,
  ZUSERNAME TEXT,
  ZLID TEXT
);
INSERT INTO ZWAADDRESSBOOKCONTACT VALUES
  (1, '447700900123@s.whatsapp.net', '+44 7700 900123', 'Alice Example', 'Alice', '', '', ''),
  (2, '447700900999@s.whatsapp.net', '+44 7700 900999', 'Bob Private', 'Bob', '', '', '999888777666'),
  (3, '447700900555@s.whatsapp.net', '+44 7700 900555', 'Charlie Groupmate', 'Charlie', '', '', '');
SQL

sqlite3 "$FIXTURE/LID.sqlite" <<'SQL'
PRAGMA journal_mode=WAL;
CREATE TABLE ZWAPHONENUMBERLIDPAIR (
  Z_PK INTEGER PRIMARY KEY,
  ZLID TEXT,
  ZPHONENUMBER TEXT
);
INSERT INTO ZWAPHONENUMBERLIDPAIR VALUES
  (1, '111222333444', '447700900123');
SQL

NOW_APPLE=$(($(date +%s) - 978307200))
sqlite3 "$FIXTURE/ChatStorage.sqlite" <<SQL
PRAGMA journal_mode=WAL;
CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT, ZPARTNERNAME TEXT, ZLASTMESSAGEDATE REAL, ZUNREADCOUNT INTEGER, ZARCHIVED INTEGER, ZREMOVED INTEGER, ZHIDDEN INTEGER, ZSESSIONTYPE INTEGER);
CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZMEMBERJID TEXT, ZCONTACTNAME TEXT, ZFIRSTNAME TEXT, ZISADMIN INTEGER, ZISACTIVE INTEGER);
CREATE TABLE ZWAMEDIAITEM (Z_PK INTEGER PRIMARY KEY, ZMESSAGE INTEGER, ZMEDIALOCALPATH TEXT, ZMEDIAURL TEXT, ZTITLE TEXT, ZVCARDNAME TEXT, ZFILESIZE INTEGER);
CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZSTANZAID TEXT, ZISFROMME INTEGER, ZMESSAGEDATE REAL, ZTEXT TEXT, ZMESSAGETYPE INTEGER, ZSTARRED INTEGER, ZFROMJID TEXT, ZTOJID TEXT, ZPUSHNAME TEXT, ZGROUPMEMBER INTEGER, ZMEDIAITEM INTEGER);
CREATE TABLE ZWAPROFILEPUSHNAME (Z_PK INTEGER PRIMARY KEY, ZJID TEXT, ZPUSHNAME TEXT);

INSERT INTO ZWACHATSESSION VALUES
  (1, '447700900123@s.whatsapp.net', 'Alice Example', $NOW_APPLE, 1, 0, 0, 0, 0),
  (2, '447700900999@s.whatsapp.net', 'Bob Private', $NOW_APPLE, 0, 0, 0, 0, 0),
  (3, '120363012345678901@g.us', 'Launch Group', $NOW_APPLE, 2, 0, 0, 0, 1);

INSERT INTO ZWAGROUPMEMBER VALUES
  (10, 3, '447700900555@s.whatsapp.net', 'Charlie Groupmate', 'Charlie', 0, 1),
  (11, 3, '447700900888@s.whatsapp.net', '+44 7700 900888', '', 0, 1);

INSERT INTO ZWAMEDIAITEM VALUES
  (1, 11, 'Media/447700900123@s.whatsapp.net/voice1.opus', '', 'Voice note', '', 8192);

INSERT INTO ZWAMESSAGE VALUES
  (10, 1, 'alice-msg-1', 0, $((NOW_APPLE - 60)), 'Can you check the invoice?', 0, 0, '447700900123@s.whatsapp.net', '', 'Alice', NULL, NULL),
  (11, 1, 'voice-1', 0, $NOW_APPLE, '', 3, 0, '447700900123@s.whatsapp.net', '', 'Alice', NULL, 1),
  (12, 1, 'alice-sys-1', 0, $((NOW_APPLE + 1)), 'Messages are encrypted', 6, 0, '447700900123@s.whatsapp.net', '', '', NULL, NULL),
  (20, 2, 'bob-msg-1', 0, $NOW_APPLE, 'SECRET_PIN_7741 invoice private', 0, 0, '447700900999@s.whatsapp.net', '', 'Bob', NULL, NULL),
  (30, 3, 'grp-msg-1', 0, $((NOW_APPLE - 30)), 'Hey @111222333444 please review the invoice', 0, 0, '447700900555@s.whatsapp.net', '', 'Charlie', 10, NULL),
  (31, 3, 'grp-msg-2', 0, $((NOW_APPLE - 20)), 'On it', 0, 0, '447700900888@s.whatsapp.net', '', '+44 7700 900888', 11, NULL),
  (32, 3, 'grp-evt-1', 0, $((NOW_APPLE - 10)), 'Charlie changed the subject', 10, 0, '447700900555@s.whatsapp.net', '', '', 10, NULL);
SQL

echo "==> 3. Start compiled bin/wa-gateway on http://$ADDR"
GRANTS_FILE="$FIXTURE/grants.json"
STAGE_DIR="$FIXTURE/stage"
mkdir -p "$STAGE_DIR"
chmod 700 "$STAGE_DIR"

start_gateway() {
	"$BIN" --addr "$ADDR" --container "$FIXTURE" --stage-dir "$STAGE_DIR" --grants-file "$GRANTS_FILE" --allow-fake-presence-for-test >"$FIXTURE/server.log" 2>&1 &
	GW_PID=$!
	for _ in $(seq 1 30); do
		if curl -sf "http://$ADDR/health" >/dev/null; then
			return 0
		fi
		sleep 0.1
	done
	echo "FAIL: wa-gateway did not become healthy" >&2
	cat "$FIXTURE/server.log" >&2
	exit 1
}

start_gateway
HEALTH="$(curl -sf "http://$ADDR/health")"
echo "$HEALTH" | jq -e '.ok == true and .version == "0.2.0" and .backend == "sqlite-desktop" and (.whatsappDesktopRunning | type == "boolean")' >/dev/null
echo "OK: /health returned $HEALTH"

echo "==> 4. Check /admin/chats omits phoneDigits and mint timed + until-revoked grants"
ADMIN_CHATS="$(curl -sf "http://$ADDR/admin/chats")"
if echo "$ADMIN_CHATS" | grep -q "phoneDigits"; then
	echo "FAIL: /admin/chats leaked phoneDigits" >&2
	exit 1
fi
echo "$ADMIN_CHATS" | jq -e '.chats | map(select(.name == "Alice Example" and .canDirectPrefill == true)) | length == 1' >/dev/null

MINT_JSON="$(curl -sf -X POST "http://$ADDR/admin/grants" \
	-H 'Content-Type: application/json' \
	-d '{"chatJids":["447700900123@s.whatsapp.net","120363012345678901@g.us"],"tier":"draft-only","allowMedia":true,"windowDays":30,"ttlMinutes":30,"label":"verify-timed"}')"
TOKEN="$(echo "$MINT_JSON" | jq -r '.token')"
GRANT_ID="$(echo "$MINT_JSON" | jq -r '.grantId')"
echo "$MINT_JSON" | jq -e '.chats[0].handle == "chat_1" and .chats[1].handle == "chat_2" and (.expiresAt | type == "string")' >/dev/null

FOREVER_JSON="$(curl -sf -X POST "http://$ADDR/admin/grants" \
	-H 'Content-Type: application/json' \
	-d '{"chatJids":["447700900123@s.whatsapp.net"],"tier":"read-only","allowMedia":false,"windowDays":30,"ttlMinutes":null,"label":"verify-forever"}')"
FOREVER_TOKEN="$(echo "$FOREVER_JSON" | jq -r '.token')"
FOREVER_GRANT_ID="$(echo "$FOREVER_JSON" | jq -r '.grantId')"
echo "$FOREVER_JSON" | jq -e '.expiresAt == null' >/dev/null

ADMIN_GRANTS="$(curl -sf "http://$ADDR/admin/grants")"
echo "$ADMIN_GRANTS" | jq -e --arg g1 "$GRANT_ID" --arg g2 "$FOREVER_GRANT_ID" '(.grants | map(select(.grantId == $g1)) | length == 1) and (.grants | map(select(.grantId == $g2 and .expiresAt == null)) | length == 1)' >/dev/null
if echo "$ADMIN_GRANTS" | grep -Fq "wa_cap_"; then
	echo "FAIL: /admin/grants leaked raw wa_cap_ token" >&2
	exit 1
fi

GRANTS_MODE="$(/usr/bin/stat -f '%Lp' "$GRANTS_FILE")"
[[ "$GRANTS_MODE" == "600" ]] || {
	echo "FAIL: grants.json mode is $GRANTS_MODE, want 600" >&2
	exit 1
}
if grep -Fq "wa_cap_" "$GRANTS_FILE"; then
	echo "FAIL: grants.json leaked raw wa_cap_ token" >&2
	exit 1
fi
echo "OK: minted timed ($GRANT_ID) and until-revoked ($FOREVER_GRANT_ID) grants; 0600 grants.json contains hashes only"

echo "==> 5. Positive /v1/* checks: freshness, incremental ?after=, opaque handles, system filtering, mention resolution, REAL FluidAudio ASR"
V1_CHATS="$(curl -sf -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/chats")"
echo "$V1_CHATS" | jq -e '(.chats | length == 2) and (.whatsappDesktopRunning | type == "boolean") and (if .whatsappDesktopRunning then (has("staleWarning") | not) else (.staleWarning | type == "string" and length > 0) end)' >/dev/null

V1_MSGS_1="$(curl -sf -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/chats/chat_1/messages")"
echo "$V1_MSGS_1" | jq -e '(.messages | length == 2) and (.whatsappDesktopRunning | type == "boolean")' >/dev/null
V1_MSGS_1_SYS="$(curl -sf -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/chats/chat_1/messages?includeSystem=true")"
echo "$V1_MSGS_1_SYS" | jq -e '.messages | length == 3' >/dev/null

FIRST_TS="$(echo "$V1_MSGS_1" | jq -r '.messages[0].timestamp')"
V1_MSGS_AFTER="$(curl -sf -G -H "Authorization: Bearer $TOKEN" --data-urlencode "after=$FIRST_TS" "http://$ADDR/v1/chats/chat_1/messages")"
echo "$V1_MSGS_AFTER" | jq -e '(.messages | length == 1) and (.messages[0].id == "voice-1")' >/dev/null
BAD_AFTER_CODE="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/chats/chat_1/messages?after=not-a-date")"
[[ "$BAD_AFTER_CODE" == "400" ]] || {
	echo "FAIL: invalid ?after= returned $BAD_AFTER_CODE, want 400" >&2
	exit 1
}
echo "OK: incremental ?after= cursor (strict >) and 400 on invalid timestamp verified"

V1_MSGS_2="$(curl -sf -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/chats/chat_2/messages")"
echo "$V1_MSGS_2" | jq -e '(.messages | length == 2) and (.messages[0].text == "Hey @Alice Example please review the invoice") and (.messages[1].senderName == "Member")' >/dev/null
echo "OK: includeSystem=false filtering, @<lid> mention resolution, and Member substitution verified"

V1_SEARCH="$(curl -sf -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/search?q=invoice")"
echo "$V1_SEARCH" | jq -e '(.messages | length == 2) and (.whatsappDesktopRunning | type == "boolean")' >/dev/null
SECRET_HITS="$(curl -sf -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/search?q=SECRET_PIN_7741" | jq '.messages | length')"
[[ "$SECRET_HITS" == "0" ]] || {
	echo "FAIL: secret search leaked $SECRET_HITS hits" >&2
	exit 1
}
echo "OK: scoped search returned only Alice/Group hits and 0 hits for Bob's secret"

V1_MEDIA="$(curl -sf -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/chats/chat_1/messages/voice-1/media")"
STAGED_PATH="$(echo "$V1_MEDIA" | jq -r '.stagedPath')"
[[ -f "$STAGED_PATH" ]] || {
	echo "FAIL: staged media file missing at $STAGED_PATH" >&2
	exit 1
}

V1_TR1="$(curl -sf -X POST -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/chats/chat_1/messages/voice-1/transcribe")"
echo "Transcript 1 (live fluidaudiocli): $V1_TR1"
echo "$V1_TR1" | jq -e '(.text | ascii_downcase | contains("invoice")) and (.engine == "fluidaudiocli") and (.cached == false)' >/dev/null

V1_TR2="$(curl -sf -X POST -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/chats/chat_1/messages/voice-1/transcribe")"
echo "$V1_TR2" | jq -e '.cached == true' >/dev/null
echo "OK: real on-device FluidAudio transcription + sha256 cache verified"

echo "==> 6. Optimistic draft workflow + 409 conflict + read-only tier enforcement"
V1_DRAFT_EMPTY="$(curl -sf -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/chats/chat_1/draft")"
echo "$V1_DRAFT_EMPTY" | jq -e '.draft == null' >/dev/null

V1_DRAFT_1="$(curl -sf -X POST -H "Authorization: Bearer $TOKEN" \
	-H 'Content-Type: application/json' \
	-d '{"text":"Sending the invoice now!","revision":0}' \
	"http://$ADDR/v1/chats/chat_1/draft")"
DRAFT_ID="$(echo "$V1_DRAFT_1" | jq -r '.draft.draftId')"
echo "$V1_DRAFT_1" | jq -e '.draft.revision == 1 and .draft.mode == "dm_prefill" and .draft.requiresHumanSend == true' >/dev/null

ADMIN_DRAFT_2="$(curl -sf -X PUT "http://$ADDR/admin/grants/$GRANT_ID/drafts/$DRAFT_ID" \
	-H 'Content-Type: application/json' \
	-d '{"text":"Human edited invoice reply","revision":1}')"
echo "$ADMIN_DRAFT_2" | jq -e '.draft.revision == 2' >/dev/null

CONFLICT_CODE="$(curl -s -o "$FIXTURE/conflict.json" -w '%{http_code}' -X POST \
	-H "Authorization: Bearer $TOKEN" \
	-H 'Content-Type: application/json' \
	-d '{"text":"Stale agent edit","revision":1}' \
	"http://$ADDR/v1/chats/chat_1/draft")"
[[ "$CONFLICT_CODE" == "409" ]] || {
	echo "FAIL: expected 409 conflict, got $CONFLICT_CODE" >&2
	exit 1
}
jq -e '.error == "revision conflict" and .draft.revision == 2' "$FIXTURE/conflict.json" >/dev/null
echo "OK: optimistic revision conflict returned 409 with latest revision 2"

echo "==> 7. Privacy invariant scan across all /v1/* JSON responses"
ALL_V1="$V1_CHATS
$V1_MSGS_1
$V1_MSGS_1_SYS
$V1_MSGS_AFTER
$V1_MSGS_2
$V1_SEARCH
$V1_MEDIA
$V1_TR1
$V1_DRAFT_EMPTY
$V1_DRAFT_1
$(cat "$FIXTURE/conflict.json")"

for FORBIDDEN in "447700900123" "447700900999" "447700900555" "447700900888" "111222333444" "999888777666" "120363012345678901" "@s.whatsapp.net" "@lid" "@g.us" "whatsapp://" "senderJid" "phoneDigits"; do
	if echo "$ALL_V1" | grep -Fq "$FORBIDDEN"; then
		echo "FAIL: PRIVACY VIOLATION - /v1/* output contained '$FORBIDDEN'" >&2
		exit 1
	fi
done
echo "OK: ZERO phone numbers, ZERO JIDs, ZERO whatsapp:// URLs in all /v1/* responses"

echo "==> 8. Restart persistence check (--grants-file)"
kill "$GW_PID" 2>/dev/null || true
wait "$GW_PID" 2>/dev/null || true
GW_PID=""
start_gateway
curl -sf -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/chats" | jq -e '.chats | length == 2' >/dev/null
curl -sf -H "Authorization: Bearer $FOREVER_TOKEN" "http://$ADDR/v1/chats" | jq -e '.chats | length == 1' >/dev/null
curl -sf "http://$ADDR/admin/grants" | jq -e --arg g1 "$GRANT_ID" --arg g2 "$FOREVER_GRANT_ID" '(.grants | map(select(.grantId == $g1)) | length == 1) and (.grants | map(select(.grantId == $g2 and .expiresAt == null)) | length == 1)' >/dev/null
echo "OK: persisted timed and until-revoked grants survived process restart"

echo "==> 9. Isolation (byte-identical 403) + read-only tier (403) + revoke (204 -> 401 + media cleanup)"
UNK_CODE="$(curl -s -o "$FIXTURE/unk.json" -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/chats/chat_99/messages")"
BOB_CODE="$(curl -s -o "$FIXTURE/bob.json" -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/chats/447700900999@s.whatsapp.net/messages")"
[[ "$UNK_CODE" == "403" && "$BOB_CODE" == "403" ]] || {
	echo "FAIL: expected 403/403 got $UNK_CODE/$BOB_CODE" >&2
	exit 1
}
diff -u "$FIXTURE/unk.json" "$FIXTURE/bob.json"
echo "OK: unknown handle and unscoped JID returned byte-identical 403"

RO_TOKEN="$(curl -sf -X POST "http://$ADDR/admin/grants" \
	-H 'Content-Type: application/json' \
	-d '{"chatJids":["447700900123@s.whatsapp.net"],"tier":"read-only","allowMedia":false,"windowDays":30,"ttlMinutes":30}' | jq -r '.token')"
RO_CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST \
	-H "Authorization: Bearer $RO_TOKEN" \
	-H 'Content-Type: application/json' \
	-d '{"text":"Should fail","revision":0}' \
	"http://$ADDR/v1/chats/chat_1/draft")"
[[ "$RO_CODE" == "403" ]] || {
	echo "FAIL: read-only draft returned $RO_CODE, want 403" >&2
	exit 1
}
echo "OK: read-only grant blocked drafting with 403"

curl -sf -X DELETE "http://$ADDR/admin/grants/$GRANT_ID" >/dev/null
[[ ! -e "$STAGED_PATH" ]] || {
	echo "FAIL: staged media survived revoke at $STAGED_PATH" >&2
	exit 1
}
REVOKED_CODE="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "http://$ADDR/v1/chats")"
[[ "$REVOKED_CODE" == "401" ]] || {
	echo "FAIL: revoked token returned $REVOKED_CODE, want 401" >&2
	exit 1
}
echo "OK: revoke deleted staged media and immediately invalidated token (401)"

echo "ALL REAL-BINARY VERIFICATION CHECKS PASSED."
