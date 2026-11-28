"""Live Stripe events (R2 Bronze) → Kafka commerce.events.v1 (ADR-0008).

The Worker writes every signed Stripe event to R2 at bronze/stripe/YYYY/MM/DD/<event.id>.json.
This job turns the LIVE payment and refund events into the same envelopes the payment cell emits,
so the existing consumers pick them up unchanged: platform-event-notifier (💰 to Telegram) and the
lake sink → sales marts → revenue page.

- payment_intent.succeeded → payment.intent.succeeded (amount_received)
- refund.created / refund.updated with status succeeded → payment.refund.succeeded (one per re_… id;
                             a pending PromptPay refund waits for its refund.updated)

Test-mode events are skipped. Every direct sale uses workspace_id "stripe-direct": a Payment Link
buyer has no platform workspace (the sales marts require a non-empty id).

After the broker acknowledges an envelope, a marker control/stripe-relay/sent/<envelope-id> is written,
so a rerun never sends it again; once every envelope of a raw event is sent, control/stripe-relay/seen/<file>
is written so later runs skip the file without reading it. Known gap: if the marker write fails right after
an ack, the next run sends that envelope again (the sales marts dedupe on the id; Telegram may ping twice). The public CI log
gets counts only: no amounts, ids or customer data.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import time
from collections.abc import Callable, Iterable, Mapping
from datetime import UTC, datetime
from typing import Any

TOPIC = "commerce.events.v1"
PRODUCER = "platform-webhooks-worker/stripe-relay"
WORKSPACE = "stripe-direct"
SOURCE_PREFIX = "bronze/stripe/"
MARKER_PREFIX = "control/stripe-relay/sent/"
SEEN_PREFIX = "control/stripe-relay/seen/"


def _iso(epoch: int) -> str:
    return datetime.fromtimestamp(int(epoch), UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def envelopes_for(event: Mapping[str, Any]) -> list[dict[str, Any]]:
    """The commerce envelopes one raw Stripe event stands for (none for test mode or other types)."""
    if event.get("livemode") is not True:
        return []
    obj = (event.get("data") or {}).get("object") or {}
    kind = event.get("type")
    occurred = _iso(event["created"])

    if kind == "payment_intent.succeeded":
        intent = obj.get("id")
        amount = obj.get("amount_received")
        currency = obj.get("currency")
        if not intent or not isinstance(amount, int) or amount <= 0 or not currency:
            return []
        return [{
            "id": f"payment.intent.succeeded:stripe:{intent}",
            "type": "payment.intent.succeeded",
            "version": 1,
            "occurred_at": occurred,
            "producer": PRODUCER,
            "correlation_id": intent,
            "causation_id": f"stripe:{event['id']}",
            "data": {"workspace_id": WORKSPACE, "intent_id": intent, "amount": amount,
                     "currency": currency, "provider": "stripe"},
        }]

    if kind in ("refund.created", "refund.updated"):
        # One envelope per refund, only once it has succeeded: PromptPay refunds start pending and can
        # fail, so charge.refunded (which moves amount_refunded early) is not proof of money returned.
        refund = obj.get("id")
        intent = obj.get("payment_intent")
        amount = obj.get("amount")
        currency = obj.get("currency")
        if obj.get("status") != "succeeded" or not refund or not intent or not isinstance(amount, int) \
                or amount <= 0 or not currency:
            return []
        return [{
            "id": f"payment.refund.succeeded:stripe:{refund}",
            "type": "payment.refund.succeeded",
            "version": 1,
            "occurred_at": occurred,
            "producer": PRODUCER,
            "correlation_id": intent,
            "causation_id": f"payment.intent.succeeded:stripe:{intent}",
            "data": {"workspace_id": WORKSPACE, "intent_id": intent, "refund_id": refund,
                     "amount": amount, "currency": currency},
        }]

    return []


def relay(
    keys: Iterable[str],
    sent: set[str],
    read: Callable[[str], bytes],
    publish: Callable[[str, dict[str, Any]], None],
    mark: Callable[[str], None],
    seen: set[str] | None = None,
    mark_seen: Callable[[str], None] | None = None,
) -> dict[str, int]:
    """Publish every unsent envelope; mark each one only after the broker acknowledged it."""
    seen = set() if seen is None else seen
    counts = {"events_seen": 0, "published": 0, "already_sent": 0, "skipped": 0, "unreadable": 0, "files_done": 0}
    for key in sorted(keys):
        if not key.endswith(".json"):
            continue
        name = key[len(SOURCE_PREFIX):] if key.startswith(SOURCE_PREFIX) else key
        if name in seen:
            counts["files_done"] += 1
            continue
        counts["events_seen"] += 1
        try:
            event = json.loads(read(key))
        except (ValueError, UnicodeDecodeError):
            counts["unreadable"] += 1
            continue
        envelopes = envelopes_for(event)
        if not envelopes:
            counts["skipped"] += 1
        for envelope in envelopes:
            if envelope["id"] in sent:
                counts["already_sent"] += 1
                continue
            publish(envelope["data"]["intent_id"], envelope)
            mark(envelope["id"])
            sent.add(envelope["id"])
            counts["published"] += 1
        if mark_seen is not None:
            mark_seen(name)
        seen.add(name)
    return counts


# --- I/O: R2 (S3 API) and Kafka. Kept thin so `relay` and `envelopes_for` are tested without either. ---


def _kafka_publisher(environ: Mapping[str, str]) -> tuple[Callable[[str, dict[str, Any]], None], Callable[[], None]]:
    from confluent_kafka import Producer

    with tempfile.NamedTemporaryFile("w", delete=False, suffix=".pem") as ca:
        ca.write(environ["STRIPE_RELAY_KAFKA_CA_PEM"])
    producer = Producer({
        "bootstrap.servers": environ["STRIPE_RELAY_KAFKA_BOOTSTRAP"],
        "security.protocol": "SASL_SSL",
        "sasl.mechanism": environ.get("STRIPE_RELAY_KAFKA_SASL_MECHANISM", "SCRAM-SHA-256"),
        "sasl.username": environ["STRIPE_RELAY_KAFKA_USERNAME"],
        "sasl.password": environ["STRIPE_RELAY_KAFKA_PASSWORD"],
        "ssl.ca.location": ca.name,
        "acks": "all",
        "enable.idempotence": True,
    })

    def publish(key: str, value: dict[str, Any]) -> None:
        result: dict[str, Any] = {}
        producer.produce(TOPIC, key=key.encode(), value=json.dumps(value, separators=(",", ":")).encode(),
                         on_delivery=lambda err, _msg: result.setdefault("err", err))
        deadline = time.monotonic() + 15
        while "err" not in result and time.monotonic() < deadline:
            producer.poll(0.2)
        if "err" not in result:
            raise TimeoutError("broker did not acknowledge")
        if result["err"] is not None:
            raise RuntimeError(result["err"].name())

    return publish, lambda: producer.flush(5)


def _list(s3: Any, bucket: str, prefix: str) -> list[str]:
    keys: list[str] = []
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix):
        keys.extend(item["Key"] for item in page.get("Contents", []))
    return keys


def main() -> int:
    import boto3

    env = os.environ
    bucket = env.get("STRIPE_RELAY_BUCKET", "solo-empire-hooks")
    s3 = boto3.client("s3", endpoint_url=env["STRIPE_RELAY_S3_ENDPOINT"], region_name="auto",
                      aws_access_key_id=env["STRIPE_RELAY_S3_ACCESS_KEY_ID"],
                      aws_secret_access_key=env["STRIPE_RELAY_S3_SECRET_ACCESS_KEY"])
    try:
        sent = {key[len(MARKER_PREFIX):] for key in _list(s3, bucket, MARKER_PREFIX)}
        seen = {key[len(SEEN_PREFIX):] for key in _list(s3, bucket, SEEN_PREFIX)}
        keys = _list(s3, bucket, SOURCE_PREFIX)
        publish, close = _kafka_publisher(env)
        try:
            counts = relay(
                keys,
                sent,
                read=lambda key: s3.get_object(Bucket=bucket, Key=key)["Body"].read(),
                publish=publish,
                mark=lambda envelope_id: s3.put_object(Bucket=bucket, Key=MARKER_PREFIX + envelope_id, Body=b""),
                seen=seen,
                mark_seen=lambda name: s3.put_object(Bucket=bucket, Key=SEEN_PREFIX + name, Body=b""),
            )
        finally:
            close()
    except Exception as exc:  # the public log gets the error class only
        print(json.dumps({"ok": False, "error": type(exc).__name__}))
        return 1
    print(json.dumps({"ok": counts["unreadable"] == 0, **counts}))
    return 0 if counts["unreadable"] == 0 else 2


if __name__ == "__main__":
    sys.exit(main())
