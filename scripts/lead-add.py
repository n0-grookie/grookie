#!/usr/bin/env python3
"""Record a Discord lead flag in n0me through `norm-cli records`.

The bridge hands a lead-intake thread to this script once someone in the thread has
answered what company the lead is at and whether it is a product request. Every write
goes through `norm-cli records` (see `~/n0me/src/docs/cli-records.md`), which is the
only write door that replicates: n0me's SQLite tables are projections of the Loro CRDT,
so a row inserted with `sqlite3` here would never reach a laptop and the next
projection pass would drop it. The old `inbox/` drop directory is not read by anything
and is not written to any more.

    python3 scripts/lead-add.py --features                      # what to offer
    python3 scripts/lead-add.py --list                          # intakes already recorded
    python3 scripts/lead-add.py --company Seunzt \\
        --company-description 'runs iroh on ~400 devices' \\
        --domain seunzt.com --feature Authentication --body - <<'TXT'
    we run iroh on ~400 devices and the relay bill is getting silly
    TXT

What it does, in order, each step a separate CLI call:

    records list   company + contact, so an existing record is never duplicated
    records create company        --id <uuid>   {name, description, url}
    records create contact        --id <uuid>   {name, contact_type: "Lead", ...}
    records link                 --contact <uuid> --company <uuid>
    records create feature_request --id <uuid>  {details, context, source, importance}

The three UUIDs are minted before the first write and kept in a manifest under
`--state-dir`, keyed on the flagged message. That is what makes a retry safe: if a call
times out the script reads the UUID back before deciding anything, and re-running the
same command resumes instead of creating a second company. Print the manifest path with
`--show-ids` to keep the UUIDs with the task.

Company has no `domain` field (`records create company` rejects it), so `--domain`
becomes the company `url` and is also named in the description, where search finds it.
A feature request's title is the first line of `details`, which is how the app does it.

Exit codes: 0 recorded (or dry run), 2 invalid input, 3 n0me already has that company or
contact, 4 the CRM could not be written - profile busy, binary missing, or a step failed
after its UUID was kept.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path

N0ME_HOME = Path.home() / "Library" / "Application Support" / "n0me"
DEFAULT_DB = N0ME_HOME / "db.sqlite"
DEFAULT_NORM_CLI = Path.home() / ".local" / "bin" / "norm-cli"
DEFAULT_STATE = Path.home() / "Library" / "Application Support" / "grookie" / "leads"

# `records` is a request to the running service (or to the profile when it is stopped),
# so a slow call is possible; a hung one must not outlive the intake thread.
STEP_TIMEOUT = 90.0

FREE_MAIL_DOMAINS = {
    "gmail.com",
    "googlemail.com",
    "outlook.com",
    "hotmail.com",
    "live.com",
    "yahoo.com",
    "icloud.com",
    "me.com",
    "proton.me",
    "protonmail.com",
}

IMPORTANCE_LABELS = {1: "nice to have", 2: "important", 3: "blocking"}


class RecordsError(RuntimeError):
    """A `norm-cli records` call failed. `missing` marks a read of an absent record."""

    def __init__(self, message: str, *, missing: bool = False) -> None:
        super().__init__(message)
        self.missing = missing


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Record a lead captured from a Discord reaction in n0me via norm-cli.",
    )
    company = parser.add_argument_group("company (required - this is what the intake asks)")
    company.add_argument("--company", help="company name")
    company.add_argument(
        "--company-description",
        dest="company_description",
        help="what they do or what this is about, in the words people used",
    )
    company.add_argument(
        "--domain",
        help="company domain; taken from --email when unset, never a free mail domain",
    )

    person = parser.add_argument_group("person (optional - usually read off the message)")
    person.add_argument("--person-name", dest="person_name")
    person.add_argument("--email")
    person.add_argument(
        "--discord",
        help="Discord profile link or handle; a bare snowflake becomes a profile link",
    )
    person.add_argument("--github", help="GitHub URL or bare username")
    person.add_argument("--url", help="their site, LinkedIn, or X profile")

    request = parser.add_argument_group("feature request")
    request.add_argument(
        "--feature",
        help="which product feature this is, by title or id (see --features)",
    )
    request.add_argument(
        "--no-feature",
        dest="no_feature",
        action="store_true",
        help="the answer was that this is not a product request",
    )
    request.add_argument(
        "--body",
        help="the feature request body: the flagged message text, verbatim. Pass '-' to read stdin, which is the safe form for quoted text",
    )
    request.add_argument(
        "--importance",
        type=int,
        choices=sorted(IMPORTANCE_LABELS),
        help="1 nice to have (default), 2 important, 3 blocking",
    )

    source = parser.add_argument_group("source")
    source.add_argument("--source-url", dest="source_url", help="jump link of the flagged message")
    source.add_argument("--thread-url", dest="thread_url", help="link of the intake thread")
    source.add_argument(
        "--reactor",
        action="append",
        default=[],
        help="who reacted to flag it; repeatable",
    )
    source.add_argument("--answered-by", dest="answered_by", help="whoever supplied the answers")

    crm = parser.add_argument_group("crm")
    crm.add_argument(
        "--norm-cli",
        dest="norm_cli",
        default=os.environ.get("NORM_CLI", str(DEFAULT_NORM_CLI)),
        help=f"norm-cli binary (default: {DEFAULT_NORM_CLI})",
    )
    crm.add_argument(
        "--repo",
        default=os.environ.get("NORM_REPO", str(N0ME_HOME)),
        help=f"n0me profile to write (default: {N0ME_HOME})",
    )
    crm.add_argument(
        "--db",
        default=os.environ.get("N0ME_DB", str(DEFAULT_DB)),
        help=f"n0me database to read the product backlog from, read-only (default: {DEFAULT_DB})",
    )
    crm.add_argument(
        "--state-dir",
        dest="state_dir",
        default=os.environ.get("GROOKIE_LEAD_STATE", str(DEFAULT_STATE)),
        help=f"where the per-intake UUID manifests live (default: {DEFAULT_STATE})",
    )

    parser.add_argument(
        "--force",
        action="store_true",
        help="create it even if n0me already has that company or contact",
    )
    parser.add_argument(
        "--partial",
        action="store_true",
        help="the intake stopped early; says so in the record description",
    )
    parser.add_argument("--features", action="store_true", help="list the current product features and exit")
    parser.add_argument("--list", action="store_true", help="list recorded intakes and exit")
    parser.add_argument("--show-ids", dest="show_ids", action="store_true", help="print the UUIDs and exit")
    parser.add_argument("--dry-run", dest="dry_run", action="store_true", help="print the calls, run none")
    return parser.parse_args(argv)


# --- norm-cli ---------------------------------------------------------------------------


def records(
    norm_cli: str,
    repo: str,
    *args: str,
    payload: dict | None = None,
) -> dict | list:
    """Run one `records` subcommand and return its JSON.

    Diagnostics are on stderr and failures are nonzero (docs/cli-records-reference.md),
    so stderr is the error message worth showing a human. A read of an absent record is
    not a failure of the intake - it is the answer "not there yet" - so it comes back as
    RecordsError(missing=True) rather than a crash.
    """
    binary = shutil.which(norm_cli) or str(Path(norm_cli).expanduser())
    if not Path(binary).is_file():
        raise RecordsError(f"norm-cli not found at {binary}; set NORM_CLI or --norm-cli")
    command = [binary, "--repo", str(Path(repo).expanduser()), "records", *args]
    stdin = None
    if payload is not None:
        stdin = json.dumps(payload, ensure_ascii=False)
    try:
        proc = subprocess.run(
            command, input=stdin, capture_output=True, text=True, timeout=STEP_TIMEOUT
        )
    except subprocess.TimeoutExpired:
        # The write may still have committed. Callers keep their UUID and read it back.
        raise RecordsError(f"timed out after {STEP_TIMEOUT:.0f}s: {' '.join(args[:2])}")
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip() or f"exit {proc.returncode}"
        raise RecordsError(detail, missing="not found" in detail.lower())
    out = proc.stdout.strip()
    if not out:
        return {}
    try:
        return json.loads(out)
    except json.JSONDecodeError as error:
        raise RecordsError(f"unreadable output from {' '.join(args[:2])}: {error}")


def exists(kind: str, record_id: str, norm_cli: str, repo: str) -> bool:
    """Is this UUID already written? Used after a timeout, before any retry."""
    try:
        records(norm_cli, repo, "get", kind, record_id)
        return True
    except RecordsError as error:
        if error.missing:
            return False
        raise


def search(kind: str, term: str, norm_cli: str, repo: str) -> list[dict]:
    """Full-text search of the shared projection (name, description, url, email)."""
    term = (term or "").strip()
    if not term:
        return []
    result = records(norm_cli, repo, "list", kind, "--search", term, "--limit", "25")
    return result if isinstance(result, list) else []


def create(
    kind: str,
    record_id: str,
    fields: dict,
    norm_cli: str,
    repo: str,
) -> dict:
    """Create one record, tolerating the case where it already exists.

    `create` never overwrites an existing ID, so a retry after a timeout would otherwise
    fail the whole intake on a step that already worked.
    """
    try:
        result = records(norm_cli, repo, "create", kind, "--id", record_id, payload=fields)
    except RecordsError as error:
        if "already exists" in str(error).lower() and exists(kind, record_id, norm_cli, repo):
            return {"id": record_id, "kind": kind, "reused": True}
        raise
    return result if isinstance(result, dict) else {"id": record_id, "kind": kind}


# --- reads that stay on SQLite ----------------------------------------------------------


def open_db(path: Path) -> sqlite3.Connection | None:
    """Read-only: the product backlog is not a `records` kind, so there is no CLI read.

    Reads are safe while the service holds the write lock; writes are what must go
    through the CLI.
    """
    if not path.exists():
        return None
    try:
        return sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2.0)
    except sqlite3.Error:
        return None


def list_features(db_path: Path) -> list[tuple[str, str, str]] | None:
    """(id, title, stage) for the product backlog, or None if n0me cannot be read."""
    conn = open_db(db_path)
    if conn is None:
        return None
    try:
        return conn.execute(
            "select id, title, stage from product_features order by priority desc, title"
        ).fetchall()
    except sqlite3.Error:
        return None
    finally:
        conn.close()


def resolve_feature(db_path: Path, wanted: str) -> tuple[str | None, str]:
    """Match what someone said to a current feature.

    Returns (id_or_None, title_to_store). An unmatched name is kept as text rather than
    dropped: a new feature is a real answer, and `feature_request` has no requirement
    that it name an existing feature.
    """
    features = list_features(db_path)
    if features is None:
        return None, wanted.strip()
    needle = wanted.strip().casefold()
    for feature_id, title, _stage in features:
        if feature_id == wanted.strip() or feature_id.startswith(wanted.strip()):
            return feature_id, title
    for feature_id, title, _stage in features:
        if title.strip().casefold() == needle:
            return feature_id, title
    return None, wanted.strip()


# --- normalising what the thread said ----------------------------------------------------


def normalize_url(value: str | None, prefix: str) -> str | None:
    """Store what the CRM already stores: full URLs, not bare handles."""
    if value is None:
        return None
    value = value.strip()
    if not value:
        return None
    if value.startswith(("http://", "https://")):
        return value
    if value.startswith("@"):
        value = value[1:]
    return f"{prefix.rstrip('/')}/{value}"


def normalize_discord(value: str | None) -> str | None:
    """Store a handle or a snowflake, not a profile URL.

    That is the shape the CLI docs use (`"discord":"ada"`), and the CRM keeps identity
    columns as values rather than links - `github` is a URL only because the imported
    rows are URLs. A snowflake stays digits: it is the unique one of the two.
    """
    if value is None:
        return None
    value = value.strip()
    if not value:
        return None
    profile = re.search(r"discord(?:app)?\.com/users/(\d{15,25})", value)
    if profile:
        return profile.group(1)
    if value.startswith("@"):
        value = value[1:]
    return value.rstrip("/")


def domain_from_email(email: str | None) -> str | None:
    if not email or "@" not in email:
        return None
    domain = email.rsplit("@", 1)[1].strip().lower()
    # A gmail.com "company" is not a company; leave it out rather than pollute Company.
    if domain in FREE_MAIL_DOMAINS:
        return None
    return domain or None


def read_body(args: argparse.Namespace) -> str | None:
    if args.body is None:
        return None
    if args.body != "-":
        return args.body.strip() or None
    return sys.stdin.read().strip() or None


def build_plan(args: argparse.Namespace, body: str | None, ids: dict) -> dict:
    """The four writes this intake means, as data. No CLI calls here: --dry-run prints this."""
    email = (args.email or "").strip().lower() or None
    person_name = (args.person_name or "").strip() or None
    domain = (args.domain or "").strip().lower().removeprefix("www.") or domain_from_email(email)

    description = (args.company_description or "").strip()
    if domain and domain not in description:
        # `domain` is not a writable company field, so it goes where search will find it.
        description = f"{description} (domain {domain})".strip()

    company = {
        "name": (args.company or "").strip(),
        "description": description or None,
        "url": f"https://{domain}" if domain else None,
    }
    contact = None
    if person_name or email or args.discord or args.github or args.url:
        contact = {
            "name": person_name or (args.discord or args.github or email or "unknown"),
            "contact_type": "Lead",
            "email": email,
            "discord": normalize_discord(args.discord),
            "github": normalize_url(args.github, "https://github.com/"),
            "url": normalize_url(args.url, "https://"),
            "description": None,
        }
    feature_request = None
    if not args.no_feature and args.feature:
        _feature_id, title = resolve_feature(Path(args.db).expanduser(), args.feature)
        details = f"{title}\n\n{body or ''}".strip()
        feature_request = {
            "title": title,
            "details": details,
            "context": {
                "company_id": ids["company"],
                "person_id": ids.get("contact"),
                "deal_id": None,
            },
            "source": {
                "requester": args.person_name or (args.reactor[0] if args.reactor else None) or "discord",
                "url": args.source_url,
            },
            "importance": args.importance or 1,
        }
    provenance = {
        "message_url": args.source_url,
        "thread_url": args.thread_url,
        "reactors": args.reactor,
        "answered_by": args.answered_by,
        "partial": bool(args.partial),
    }
    return {
        "ids": ids,
        "company": company,
        "contact": contact,
        "feature_request": feature_request,
        "provenance": provenance,
    }


def validate(plan: dict, args: argparse.Namespace, body: str | None) -> list[str]:
    problems = []
    if not plan["company"]["name"]:
        problems.append("--company is required: the intake exists to capture the company")
    if not args.no_feature and not args.feature:
        problems.append(
            "answer the second question: --feature <one of --features> for a product "
            "request, or --no-feature when it is not one"
        )
    if not args.no_feature and args.feature and not body:
        problems.append(
            "a feature request needs --body: the flagged message text, verbatim "
            "('-' reads it from stdin, which survives quotes)"
        )
    if args.no_feature and args.feature:
        problems.append("--feature and --no-feature contradict each other")
    if args.no_feature and body:
        problems.append("--body was given with --no-feature: drop one of them")
    if not plan["provenance"]["message_url"]:
        problems.append("no --source-url: nothing says where this came from")
    return problems


# --- the duplicate check -----------------------------------------------------------------


def find_existing(plan: dict, norm_cli: str, repo: str, force: bool) -> list[str]:
    """Readable descriptions of anything we would be duplicating.

    `records list --search` is the documented way to check before writing, and it is
    full-text, so a name, an email, or a domain named in a description all match. Exact
    comparison happens here in Python because search is a fuzzy top-N, not a lookup.

    A failed read is raised, not swallowed: "could not check" must not be read as
    "nothing there" and turned into a duplicate company.
    """
    if force:
        return []
    found: list[str] = []
    company = plan["company"]
    domain = (company.get("url") or "").removeprefix("https://")
    for term in filter(None, [company["name"], domain]):
        for row in search("company", term, norm_cli, repo):
            record = row.get("record") or {}
            name = (record.get("name") or "").strip().casefold()
            url = (record.get("url") or "").removeprefix("https://").removeprefix("www.")
            if company["name"] and name == company["name"].strip().casefold():
                found.append(f"company id={row.get('id')} name={record.get('name')!r}")
            elif domain and url == domain:
                found.append(
                    f"company id={row.get('id')} name={record.get('name')!r} domain={domain}"
                )
        if found:
            return found

    contact = plan["contact"] or {}
    email = (contact.get("email") or "").lower()
    handle = (contact.get("discord") or "").split("/")[-1].lower()
    for term in filter(None, [email, contact.get("name")]):
        for row in search("contact", term, norm_cli, repo):
            record = row.get("record") or {}
            same_email = bool(email) and (record.get("email") or "").lower() == email
            same_name = bool(contact.get("name")) and (
                record.get("name") or ""
            ).strip().casefold() == contact["name"].strip().casefold()
            same_handle = bool(handle) and handle in (record.get("discord") or "").lower()
            if same_email or same_name or same_handle:
                found.append(f"contact id={row.get('id')} name={record.get('name')!r}")
        if found:
            break
    return found


# --- the manifest ------------------------------------------------------------------------


def intake_key(args: argparse.Namespace) -> str:
    """Stable per flagged message, so a re-run resumes the same three UUIDs."""
    basis = f"{args.source_url}|{(args.company or '').strip().casefold()}"
    return hashlib.sha256(basis.encode()).hexdigest()[:16]


def manifest_path(state_dir: Path, args: argparse.Namespace) -> Path:
    key = intake_key(args)
    slug = re.sub(r"[^a-z0-9]+", "-", (args.company or "lead").casefold()).strip("-")[:32]
    return state_dir / f"{key}-{slug or 'lead'}.json"


def load_ids(path: Path) -> dict:
    if path.exists():
        try:
            data = json.loads(path.read_text())
            ids = data.get("ids") or {}
            if ids.get("company"):
                return {k: v for k, v in ids.items() if v}
        except (json.JSONDecodeError, OSError):
            pass  # an unreadable manifest must not block the intake; mint fresh ids
    return {}


def save_ids(path: Path, args: argparse.Namespace, ids: dict, plan: dict, done: list[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    record = {
        "ids": ids,
        "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "steps_done": done,
        "company": plan["company"],
        "contact": plan["contact"],
        "feature_request": (plan["feature_request"] or {}).get("title"),
        "source": plan["provenance"],
    }
    target = path.with_suffix(".json.tmp")
    target.write_text(json.dumps(record, ensure_ascii=False, indent=2, sort_keys=True) + "\n")
    os.chmod(target, 0o600)
    os.replace(target, path)


def mint_ids(args: argparse.Namespace, path: Path, plan_needs_contact: bool, plan_needs_request: bool) -> dict:
    ids = load_ids(path)
    ids.setdefault("company", str(uuid.uuid4()))
    if plan_needs_contact:
        ids.setdefault("contact", str(uuid.uuid4()))
    if plan_needs_request:
        ids.setdefault("request", str(uuid.uuid4()))
    return ids


# --- the writes --------------------------------------------------------------------------


def record_lead(plan: dict, norm_cli: str, repo: str) -> list[str]:
    """Create company, contact, link, feature request. Returns what was written."""
    ids = plan["ids"]
    done: list[str] = []

    create("company", ids["company"], compact(plan["company"]), norm_cli, repo)
    done.append(f"company {ids['company']}")

    if plan["contact"]:
        create("contact", ids["contact"], compact(plan["contact"]), norm_cli, repo)
        done.append(f"contact {ids['contact']}")
        records(norm_cli, repo, "link", "--contact", ids["contact"], "--company", ids["company"])
        done.append("link")

    if plan["feature_request"]:
        request = plan["feature_request"]
        create(
            "feature_request",
            ids["request"],
            compact(
                {
                    "details": request["details"],
                    "context": request["context"],
                    "source": request["source"],
                    "importance": request["importance"],
                }
            ),
            norm_cli,
            repo,
        )
        done.append(f"feature_request {ids['request']}")
    return done


def compact(fields: dict) -> dict:
    """Drop unset keys: the CLI takes only the fields you want to set, and rejects nulls
    it cannot write."""
    return {k: v for k, v in fields.items() if v is not None}


def describe(plan: dict) -> str:
    company = plan["company"]["name"]
    request = plan["feature_request"]
    if request:
        importance = IMPORTANCE_LABELS.get(request["importance"], "")
        detail = f" — feature request: {request['title']} ({importance})"
    else:
        detail = " — no product request"
    state = " (partial intake)" if plan["provenance"]["partial"] else ""
    return f"{company}{detail}{state}"


# --- entry points ------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    db_path = Path(args.db).expanduser()
    state_dir = Path(args.state_dir).expanduser()

    if args.features:
        features = list_features(db_path)
        if features is None:
            print(
                f"cannot read features from {db_path}; ask for the feature by name and "
                "record the text as given",
                file=sys.stderr,
            )
            return 2
        if not features:
            print("n0me has no product features yet; ask for the feature by name")
            return 0
        print("current product features (n0me):")
        for _feature_id, title, stage in features:
            print(f"  {title}  [{stage}]")
        return 0

    if args.list:
        manifests = sorted(state_dir.glob("*.json")) if state_dir.exists() else []
        if not manifests:
            print(f"no intakes recorded in {state_dir}")
            return 0
        print(f"{len(manifests)} intake(s) recorded in {state_dir}:")
        for path in manifests:
            try:
                data = json.loads(path.read_text())
            except (json.JSONDecodeError, OSError):
                print(f"  {path.name}")
                continue
            steps = ",".join(s.split()[0] for s in data.get("steps_done") or [])
            print(f"  {path.name}  [{steps or 'nothing'}] {data.get('company', {}).get('name', '')}")
        return 0

    path = manifest_path(state_dir, args)
    body = read_body(args)
    needs_contact = bool(args.person_name or args.email or args.discord or args.github or args.url)
    needs_request = bool(not args.no_feature and args.feature)
    ids = mint_ids(args, path, needs_contact, needs_request)
    plan = build_plan(args, body, ids)

    problems = validate(plan, args, body)
    if problems:
        for problem in problems:
            print(f"not recorded: {problem}", file=sys.stderr)
        return 2

    if args.show_ids:
        print(json.dumps({"manifest": str(path), **ids}, indent=2))
        return 0

    if args.dry_run:
        print(json.dumps(plan, ensure_ascii=False, indent=2, sort_keys=True))
        print(f"\ndry run: would record {describe(plan)}\nthe real run keeps its ids in {path}", file=sys.stderr)
        return 0

    try:
        duplicates = find_existing(plan, args.norm_cli, args.repo, args.force)
    except RecordsError as error:
        print(f"not recorded: cannot read n0me - {error}", file=sys.stderr)
        detail = str(error).lower()
        if any(word in detail for word in ("in use", "lock", "socket", "busy")):
            print(
                "the running n0me service does not expose the records control socket, so "
                "the profile cannot be opened while it runs: an operator must update and "
                "restart it once (python3 scripts/grookie/update.py in ~/n0me/src, needs "
                "sudo). Nothing was written.",
                file=sys.stderr,
            )
        return 4

    if duplicates:
        print(
            "not recorded: n0me already has this -\n  "
            + "\n  ".join(duplicates)
            + "\nupdate what is there instead (`records update <kind> <id> --expected-version …`),"
            " or pass --force to create it anyway",
            file=sys.stderr,
        )
        return 3

    try:
        done = record_lead(plan, args.norm_cli, args.repo)
    except RecordsError as error:
        save_ids(path, args, ids, plan, [])
        print(f"failed: {error}", file=sys.stderr)
        print(
            "the UUIDs are kept, so re-running this exact command resumes rather than "
            f"duplicating: {path}\nbefore retrying, read each one back: "
            f"{args.norm_cli} --repo {args.repo} records get <kind> <id>",
            file=sys.stderr,
        )
        return 4

    save_ids(path, args, ids, plan, done)
    print(f"recorded {describe(plan)}")
    print(f"company {ids['company']}")
    if needs_contact:
        print(f"contact {ids['contact']} (contact_type Lead, linked to the company)")
    if needs_request:
        print(f"feature_request {ids['request']} (in triage)")
    print(f"manifest: {path}")
    print("status: written through norm-cli, so it replicates to the laptops on the next sync")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
