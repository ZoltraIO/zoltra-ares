"""Build the small derived P07 catalog index from the pinned official releases.

Use the official, hash-verified ATT&CK Enterprise v20.1 STIX 2.1 bundle and
ATLAS v2026.11 YAML export. This script extracts only tactic and technique IDs,
names, catalog object IDs, citation links, and technique-to-tactic relationships;
it does not copy catalog prose, mitigations or case studies.

Example (with the repository Python environment that provides PyYAML):
  python3 -B scripts/build-p07-catalog.py \\
    --attack /path/to/enterprise-attack.json \\
    --atlas /path/to/ATLAS-2026.11.yaml
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys

import yaml

ATTACK = {
    "framework": "attack-enterprise",
    "name": "MITRE ATT&CK Enterprise",
    "release": "v20.1",
    "format": "STIX 2.1",
    "source_url": "https://github.com/mitre-attack/attack-stix-data/releases/download/v20.1/enterprise-attack.json",
    "source_bytes": 55277605,
    "source_sha256": "539a843a7b53ed9749740b2123dddae3726b1a4831841c32aca740b011b910b5",
    "release_url": "https://github.com/mitre-attack/attack-stix-data/releases/tag/v20.1",
    "pin_commit": "f59b03ecf828579d5f9e93683ce25b7e2e5fd9d7",
    "license_url": "https://github.com/mitre-attack/attack-stix-data/blob/f59b03ecf828579d5f9e93683ce25b7e2e5fd9d7/LICENSE.txt",
    "notice": "© 2026 The MITRE Corporation. This work is reproduced and distributed with the permission of The MITRE Corporation. See config/p07-catalog/ATTACK-LICENSE.txt.",
}

ATLAS = {
    "framework": "atlas",
    "name": "MITRE ATLAS",
    "release": "v2026.11",
    "format": "6.2.0",
    "source_url": "https://github.com/mitre-atlas/atlas-data/releases/download/v2026.11/ATLAS-2026.11.yaml",
    "source_bytes": 1277908,
    "source_sha256": "e35c866d6a8758643a81c0bb78b83516d96d60eb4f0a7044379ea9e4d500d3ce",
    "release_url": "https://github.com/mitre-atlas/atlas-data/releases/tag/v2026.11",
    "pin_commit": "1d789c03d4a76db50bad63c0cd7a1a7e79e23e0e",
    "license_url": "https://github.com/mitre-atlas/atlas-data/blob/1d789c03d4a76db50bad63c0cd7a1a7e79e23e0e/LICENSE",
    "notice": "Copyright 2021-2026 MITRE. Licensed under the Apache License, Version 2.0. See config/p07-catalog/ATLAS-LICENSE.txt.",
}


def verify(path: Path, expected: dict) -> bytes:
    data = path.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if len(data) != expected["source_bytes"]:
        raise SystemExit(f"{path}: unexpected size {len(data)} (expected {expected['source_bytes']})")
    if digest != expected["source_sha256"]:
        raise SystemExit(f"{path}: SHA-256 {digest} does not match the pinned release")
    return data


def external_id(obj: dict, source: str = "mitre-attack") -> str | None:
    for ref in obj.get("external_references", []):
        if ref.get("source_name") == source and ref.get("external_id"):
            return ref["external_id"]
    return None


def external_url(obj: dict, source: str = "mitre-attack") -> str | None:
    for ref in obj.get("external_references", []):
        if ref.get("source_name") == source and ref.get("url"):
            return ref["url"]
    return None


def versioned_attack_url(url: str | None, tid: str) -> str:
    # The ATT&CK website serves the v20.1 object pages under /versions/v20/
    # (the page itself labels the release "ATT&CK v20.1"). Keep the object path
    # from the official STIX external reference and add the version prefix.
    if not url or not url.startswith("https://attack.mitre.org/"):
        raise SystemExit(f"ATT&CK object {tid} has unexpected citation URL: {url!r}")
    path = url.removeprefix("https://attack.mitre.org/").rstrip("/")
    if not path.startswith(("techniques/", "tactics/")):
        raise SystemExit(f"ATT&CK object {tid} has unexpected citation path: {url!r}")
    return f"https://attack.mitre.org/versions/v20/{path}/"


def load_attack(path: Path) -> tuple[list[dict], list[dict], dict]:
    verify(path, ATTACK)
    bundle = json.loads(path.read_text(encoding="utf-8"))
    if bundle.get("type") != "bundle":
        raise SystemExit("ATT&CK input is not a STIX bundle")
    objects = bundle.get("objects", [])
    collections = [obj for obj in objects if obj.get("type") == "x-mitre-collection"]
    if len(collections) != 1:
        raise SystemExit(f"expected one ATT&CK collection object, found {len(collections)}")
    collection = collections[0]
    if collection.get("id") != "x-mitre-collection--1f5f1533-f617-4ca8-9ab4-6a02367fa019":
        raise SystemExit(f"unexpected ATT&CK collection id: {collection.get('id')!r}")
    if collection.get("x_mitre_version") != "20.1":
        raise SystemExit(f"unexpected ATT&CK collection version: {collection.get('x_mitre_version')!r}")
    if (collection.get("spec_version") != "2.1"
            or collection.get("x_mitre_attack_spec_version") != "3.3.0"):
        raise SystemExit("unexpected ATT&CK STIX or ATT&CK spec version")

    tactics = []
    phase_to_id = {}
    for obj in objects:
        if obj.get("type") != "x-mitre-tactic" or obj.get("revoked") or obj.get("deprecated"):
            continue
        tid = external_id(obj)
        if not tid:
            raise SystemExit(f"ATT&CK tactic without MITRE external ID: {obj.get('id')}")
        url = versioned_attack_url(external_url(obj), tid)
        shortname = obj.get("x_mitre_shortname")
        if not shortname:
            raise SystemExit(f"ATT&CK tactic without shortname: {tid}")
        phase_to_id[shortname] = tid
        tactics.append({
            "id": tid, "name": obj["name"], "shortname": shortname,
            "catalog_object_id": obj["id"], "citation_url": url,
        })

    techniques = []
    seen = set()
    for obj in objects:
        if obj.get("type") != "attack-pattern" or obj.get("revoked") or obj.get("deprecated"):
            continue
        tid = external_id(obj)
        if not tid:
            raise SystemExit(f"ATT&CK technique without MITRE external ID: {obj.get('id')}")
        if tid in seen:
            raise SystemExit(f"duplicate active ATT&CK technique ID: {tid}")
        seen.add(tid)
        url = versioned_attack_url(external_url(obj), tid)
        phases = [phase.get("phase_name") for phase in obj.get("kill_chain_phases", [])]
        mapped = []
        for phase in phases:
            if phase not in phase_to_id:
                raise SystemExit(f"ATT&CK technique {tid} names unknown tactic phase {phase!r}")
            if phase_to_id[phase] not in mapped:
                mapped.append(phase_to_id[phase])
        if not mapped:
            raise SystemExit(f"ATT&CK technique {tid} has no mapped tactic")
        techniques.append({
            "id": tid, "name": obj["name"], "catalog_object_id": obj["id"],
            "citation_url": url, "tactics": sorted(mapped),
        })

    tactics.sort(key=lambda entry: entry["id"])
    techniques.sort(key=lambda entry: entry["id"])
    if len(tactics) != 15:
        raise SystemExit(f"expected 15 active ATT&CK Enterprise tactics, found {len(tactics)}")
    if len(techniques) != 718:
        raise SystemExit(f"expected 718 active ATT&CK Enterprise techniques/sub-techniques, found {len(techniques)}")
    return tactics, techniques, bundle


def load_atlas(path: Path) -> tuple[list[dict], list[dict], dict]:
    verify(path, ATLAS)
    content = yaml.safe_load(path.read_text(encoding="utf-8"))
    if content.get("format-version") != "6.2.0":
        raise SystemExit(f"unexpected ATLAS format version: {content.get('format-version')!r}")
    collection = content.get("collection", {})
    if (collection.get("id") != "ATLAS-collection"
            or collection.get("version") != "2026.11"
            or collection.get("uuid") != "7a735cfc-0469-5d8b-b11f-d014be33394e"):
        raise SystemExit("unexpected ATLAS collection identity or version")
    raw_tactics = content.get("tactics", {})
    raw_techniques = content.get("techniques", {})
    relationships = content.get("relationships", {})

    atlas_source = f"https://github.com/mitre-atlas/atlas-data/blob/{ATLAS['pin_commit']}/dist/v6/ATLAS-2026.11.yaml"
    tactics = []
    tactic_ids = set()
    for tid, obj in raw_tactics.items():
        if obj.get("object-type") != "tactic":
            raise SystemExit(f"ATLAS tactics entry {tid} has unexpected object type")
        tactics.append({
            "id": tid, "name": obj["name"], "catalog_object_id": obj["uuid"],
            "citation_url": atlas_source,
        })
        tactic_ids.add(tid)

    techniques = []
    top_level = 0
    sub_techniques = 0
    for tid, obj in raw_techniques.items():
        if obj.get("object-type") != "technique":
            raise SystemExit(f"ATLAS techniques entry {tid} has unexpected object type")
        # ATLAS IDs are AML.TNNNN (top level) and AML.TNNNN.NNN (sub-technique).
        if tid.count(".") == 1:
            top_level += 1
        elif tid.count(".") == 2:
            sub_techniques += 1
        else:
            raise SystemExit(f"unexpected ATLAS technique ID shape: {tid}")
        achieved = []
        for relation in relationships.get(tid, {}).get("achieves", []):
            target = relation.get("target")
            if (relation.get("source") != tid or relation.get("relationship-type") != "achieves"
                    or target not in tactic_ids):
                raise SystemExit(f"ATLAS technique {tid} has an invalid achieves relationship")
            if target not in achieved:
                achieved.append(target)
        if not achieved:
            raise SystemExit(f"ATLAS technique {tid} has no achieves tactic relationship")
        techniques.append({
            "id": tid, "name": obj["name"], "catalog_object_id": obj["uuid"],
            "citation_url": atlas_source, "tactics": sorted(achieved),
        })

    tactics.sort(key=lambda entry: entry["id"])
    techniques.sort(key=lambda entry: entry["id"])
    if len(tactics) != 16:
        raise SystemExit(f"expected 16 active ATLAS tactics, found {len(tactics)}")
    if top_level != 137 or sub_techniques != 98 or len(techniques) != 235:
        raise SystemExit(
            f"expected 137 ATLAS techniques + 98 sub-techniques = 235, found {top_level} + {sub_techniques}")
    return tactics, techniques, content


def render(attack_tactics, attack_techniques, attack_bundle, atlas_tactics, atlas_techniques, atlas_content) -> str:
    attack_collection = next(
        obj for obj in attack_bundle.get("objects", []) if obj.get("type") == "x-mitre-collection")
    atlas_collection = atlas_content.get("collection", {})
    pins = [
        {**ATTACK, "tactic_count": len(attack_tactics), "technique_count": len(attack_techniques),
         "collection_id": attack_collection.get("id", ""), "collection_version": attack_collection.get("x_mitre_version", "")},
        {**ATLAS, "tactic_count": len(atlas_tactics), "technique_count": len(atlas_techniques),
         "collection_id": atlas_collection.get("id", ""), "collection_version": atlas_collection.get("version", "")},
    ]
    lines = [
        "// Generated by scripts/build-p07-catalog.py from the pinned official releases.",
        "// Do not edit by hand. Sources, hashes, licenses and notices: THIRD_PARTY.md and config/p07-catalog/.",
        "",
        "export type PinnedCatalog = {",
        "  framework: 'attack-enterprise' | 'atlas';",
        "  name: string; release: string; format: string;",
        "  source_url: string; source_bytes: number; source_sha256: string;",
        "  release_url: string; pin_commit: string; license_url: string; notice: string;",
        "  tactic_count: number; technique_count: number;",
        "  collection_id: string; collection_version: string;",
        "};",
        "export type CatalogTactic = {",
        "  id: string; name: string; catalog_object_id: string;",
        "  citation_url?: string; shortname?: string;",
        "};",
        "export type CatalogTechnique = {",
        "  id: string; name: string; catalog_object_id: string;",
        "  citation_url?: string; tactics: readonly string[];",
        "};",
        "",
        "export const pinnedCatalogs: readonly PinnedCatalog[] = [",
    ]
    for pin in pins:
        lines.append("  " + json.dumps(pin, ensure_ascii=False) + ",")
    lines.append("];")
    lines.append("")
    lines.append("export const attackTactics: readonly CatalogTactic[] = [")
    for entry in attack_tactics:
        lines.append("  " + json.dumps(entry, ensure_ascii=False) + ",")
    lines.append("];")
    lines.append("")
    lines.append("export const attackTechniques: readonly CatalogTechnique[] = [")
    for entry in attack_techniques:
        lines.append("  " + json.dumps(entry, ensure_ascii=False) + ",")
    lines.append("];")
    lines.append("")
    lines.append("export const atlasTactics: readonly CatalogTactic[] = [")
    for entry in atlas_tactics:
        lines.append("  " + json.dumps(entry, ensure_ascii=False) + ",")
    lines.append("];")
    lines.append("")
    lines.append("export const atlasTechniques: readonly CatalogTechnique[] = [")
    for entry in atlas_techniques:
        lines.append("  " + json.dumps(entry, ensure_ascii=False) + ",")
    lines.append("];")
    lines.append("")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--attack", required=True, type=Path, help="pinned enterprise-attack.json path")
    parser.add_argument("--atlas", required=True, type=Path, help="pinned ATLAS-2026.11.yaml path")
    parser.add_argument("--out", default=Path("packages/p07/catalog-data.ts"), type=Path)
    args = parser.parse_args()

    attack_tactics, attack_techniques, attack_bundle = load_attack(args.attack)
    atlas_tactics, atlas_techniques, atlas_content = load_atlas(args.atlas)
    output = render(attack_tactics, attack_techniques, attack_bundle,
                    atlas_tactics, atlas_techniques, atlas_content)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(output, encoding="utf-8")
    print(f"wrote {args.out} ({len(output.encode('utf-8'))} bytes): "
          f"ATT&CK {len(attack_tactics)} tactics / {len(attack_techniques)} techniques; "
          f"ATLAS {len(atlas_tactics)} tactics / {len(atlas_techniques)} techniques")
    return 0


if __name__ == "__main__":
    sys.exit(main())
