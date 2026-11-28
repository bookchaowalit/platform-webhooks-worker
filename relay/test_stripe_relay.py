import json

from stripe_relay import WORKSPACE, envelopes_for, relay


def pi_event(livemode=True, amount: object = 2000, **extra):
    return {"id": "evt_1", "type": "payment_intent.succeeded", "livemode": livemode, "created": 1796000000,
            "data": {"object": {"id": "pi_1", "amount": amount, "amount_received": amount, "currency": "thb", **extra}}}


def refund_event(total, previous, event_id="evt_r1"):
    return {"id": event_id, "type": "charge.refunded", "livemode": True, "created": 1796000100,
            "data": {"object": {"id": "ch_1", "payment_intent": "pi_1", "amount_refunded": total, "currency": "thb",
                                "billing_details": {"email": "buyer@example.com"}},
                     "previous_attributes": {"amount_refunded": previous}}}


def test_live_payment_becomes_the_payment_cell_envelope():
    [env] = envelopes_for(pi_event())
    assert env["type"] == "payment.intent.succeeded"
    assert env["id"] == "payment.intent.succeeded:stripe:pi_1"
    assert env["occurred_at"] == "2026-11-30T00:53:20Z"
    assert env["data"] == {"workspace_id": WORKSPACE, "intent_id": "pi_1", "amount": 2000, "currency": "thb",
                           "provider": "stripe"}


def test_test_mode_unknown_types_and_bad_amounts_are_skipped():
    assert envelopes_for(pi_event(livemode=False)) == []
    assert envelopes_for({**pi_event(), "type": "checkout.session.completed"}) == []
    assert envelopes_for(pi_event(amount=0)) == []
    assert envelopes_for(pi_event(amount="2000")) == []


def test_refund_counts_only_this_events_delta_and_carries_no_customer_data():
    [first] = envelopes_for(refund_event(500, 0, "evt_a"))
    [second] = envelopes_for(refund_event(1500, 500, "evt_b"))
    assert (first["data"]["amount"], second["data"]["amount"]) == (500, 1000)
    assert first["data"]["refund_id"] != second["data"]["refund_id"]
    assert first["causation_id"] == "payment.intent.succeeded:stripe:pi_1"
    assert "buyer@example.com" not in json.dumps(first)
    assert envelopes_for(refund_event(500, 500)) == []


def test_relay_publishes_once_and_marks_only_after_publish():
    store = {"bronze/stripe/a.json": json.dumps(pi_event()).encode(),
             "bronze/stripe/b.json": json.dumps(pi_event(livemode=False)).encode(),
             "bronze/stripe/c.json": b"not json"}
    published, marked = [], []
    sent: set[str] = set()
    counts = relay(store, sent, store.__getitem__, lambda k, v: published.append((k, v["id"])), marked.append)
    assert counts == {"events_seen": 3, "published": 1, "already_sent": 0, "skipped": 1, "unreadable": 1}
    assert published == [("pi_1", "payment.intent.succeeded:stripe:pi_1")]
    assert marked == ["payment.intent.succeeded:stripe:pi_1"]

    again = relay(store, sent, store.__getitem__, lambda k, v: published.append(k), marked.append)
    assert again["published"] == 0 and again["already_sent"] == 1


def test_a_failed_publish_leaves_no_marker():
    store = {"bronze/stripe/a.json": json.dumps(pi_event()).encode()}
    marked = []

    def boom(_k, _v):
        raise TimeoutError("broker did not acknowledge")

    try:
        relay(store, set(), store.__getitem__, boom, marked.append)
    except TimeoutError:
        pass
    assert marked == []
