"""Optional email: one message, four separate scanner sections, CSVs attached."""
import json, os, smtplib, ssl
from email.message import EmailMessage
from pathlib import Path

sender = os.environ.get("GMAIL_USER", "")
password = os.environ.get("GMAIL_APP_PASSWORD", "").replace(" ", "")
recipient = os.environ.get("REPORT_TO", "") or sender
if not sender or not password:
    print("Email not enabled; add Gmail repository secrets to enable it.")
    raise SystemExit(0)
base = Path(__file__).resolve().parent.parent / "site"
data = json.loads((base / "summary.json").read_text())
if data["fixture"]:
    raise SystemExit("Refusing to email synthetic results")
msg = EmailMessage()
msg["From"], msg["To"] = sender, recipient
msg["Subject"] = f"NSE stock scans — {data['date']}"
lines = [f"Scan run: {data['time']} IST", ""]
url = os.environ.get("REPORT_URL", "").rstrip("/")
if url:
    lines += [f"Dashboard: {url}/", ""]
elif os.environ.get("RUN_URL"):
    lines += [f"Open workflow run (download scanner-reports artifact): {os.environ['RUN_URL']}", ""]
for r in data["results"]:
    count = r["count"] if r["count"] is not None else "Unavailable"
    lines += [r["name"], f"Status: {r['status']}", f"Unique exported stocks: {count}",
              f"Usable histories: {r['usable']} / {r['total']}",
              f"Latest input candle: {r['latest'] or 'Unavailable'}", r["message"]]
    if url:
        lines.append(f"Report: {url}/{r['id']}/report.html")
    lines.append("")
lines.append("Screening output only; verify market data independently.")
msg.set_content("\n".join(lines))
for r in data["results"]:
    file = base / r["id"] / "results.csv"
    if r["csv"] and file.exists():
        msg.add_attachment(file.read_bytes(), maintype="text", subtype="csv", filename=r["id"] + ".csv")
with smtplib.SMTP_SSL("smtp.gmail.com", 465, context=ssl.create_default_context(), timeout=30) as smtp:
    smtp.login(sender, password)
    smtp.send_message(msg)
print("Scan email sent.")
