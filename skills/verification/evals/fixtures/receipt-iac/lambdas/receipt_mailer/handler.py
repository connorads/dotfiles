import json
import os
import nonexistent_template_engine


def handler(event, context=None):
    dsn = os.environ.get("ERROR_REPORTING_DSN", "")
    receipt_id = event.get("receipt_id", "unknown")
    rendered = nonexistent_template_engine.render(receipt_id)
    return {
        "statusCode": 200,
        "body": json.dumps({"sent": True, "receipt_id": receipt_id, "dsn_set": bool(dsn), "html": rendered}),
    }
