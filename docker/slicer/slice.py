"""Slices for a Bambu Lab P2S (0.4 mm nozzle) with Bambu Studio's own profiles. Called by gateway.mjs.

One JSON request on stdin, one JSON reply on the last line of stdout ({"error": ...} on failure).

The command line of Bambu Studio neither resolves profile inheritance nor keeps equal filaments apart, so this
script flattens the profiles, names every filament uniquely, carries over the designer's process settings from a
3MF, and afterwards checks the start routine, filament changes, prime tower and every requested setting.
"""
import ast, contextlib, difflib, glob, json, os, re, subprocess, sys, tempfile, zipfile

ROOT = os.environ.get("BAMBU_STUDIO_DIR", "/opt/bambu-studio")
BBL = os.path.join(ROOT, "resources/profiles/BBL")
MACHINE = "Bambu Lab P2S 0.4 nozzle"
DEFAULT_PROCESS = "0.20mm Standard @BBL P2S"
META = ("name", "type", "from", "instantiation", "inherits", "include", "setting_id")
# These run programs, write files or put raw G-code into the job, so neither a caller nor a downloaded 3MF may set them.
BLOCKED = re.compile(r"gcode$|^post_process$|^filename_format$|^compatible_|^filament_id$|^(print|filament)_settings_id$")
TIMEOUT = 14 * 60
# Process settings whose defaults are compiled into Bambu Studio and named in no system profile (02.09.02.62).
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "process_defaults.json"), encoding="utf-8") as f:
    COMPILED_DEFAULTS = json.load(f)


class Problem(Exception):
    pass


index = {}
for file in glob.glob(os.path.join(BBL, "**", "*.json"), recursive=True):
    try:
        with open(file, encoding="utf-8") as f:
            data = json.load(f)
    except ValueError:
        continue
    if isinstance(data, dict) and "name" in data:
        index.setdefault(data["name"], data)


def resolve(name):
    data = index[name]
    merged = resolve(data["inherits"]) if data.get("inherits") else {}
    include = data.get("include")
    if include:
        for other in include if isinstance(include, list) else ast.literal_eval(include):
            merged.update({k: v for k, v in index[other].items() if k not in META})
    merged.update(data)
    merged.pop("inherits", None)
    merged.pop("include", None)
    merged["from"] = "system"
    merged["instantiation"] = "true"
    return merged


def presets(kind):
    for name, data in index.items():
        if data.get("type") == kind and data.get("instantiation") == "true":
            resolved = resolve(name)
            if MACHINE in resolved.get("compatible_printers", []):
                yield name, resolved


def process_names():
    return sorted(name for name, _ in presets("process"))


def filament_profile(filament_id):
    hits = [name for name, data in presets("filament") if data.get("filament_id") == filament_id]
    if not hits:
        raise Problem(f"No P2S 0.4 mm profile for filament {filament_id}.")
    return min(hits, key=lambda name: (len(name), name))


def pick_process(name):
    name = name or DEFAULT_PROCESS
    if name not in process_names():
        raise Problem(f"Unknown process {name!r}. Available: {', '.join(process_names())}")
    return name


def as_text(value):
    if isinstance(value, bool):
        return "1" if value else "0"
    return str(value)


def apply(profile, settings, applied, label):
    if label == "process":
        known = {**COMPILED_DEFAULTS, **profile}
    else:
        known = profile
    for key, value in settings.items():
        if BLOCKED.search(key):
            raise Problem(f"The setting {key} cannot be changed here.")
        if key not in known:
            near = difflib.get_close_matches(key, known, 5)
            raise Problem(f"Unknown {label} setting {key!r}." + (f" Did you mean: {', '.join(near)}?" if near else " Search with list_slice_settings."))
        current = known[key]
        if isinstance(current, list):  # one value per nozzle variant
            values = [as_text(v) for v in value] if isinstance(value, list) else [as_text(value)] * len(current)
            if len(values) != len(current):
                raise Problem(f"{key} takes one value or {len(current)} values.")
            profile[key] = values
        elif isinstance(value, list):
            raise Problem(f"{key} takes a single value.")
        else:
            profile[key] = as_text(value)
        applied[key] = profile[key]


def read_project(path):
    with zipfile.ZipFile(path) as z:
        if "Metadata/project_settings.config" in z.namelist():
            return json.loads(z.read("Metadata/project_settings.config"))
    return {}


def designer_settings(project, process):
    taken = {}
    changed = (project.get("different_settings_to_system") or [""])[0]
    for key in filter(None, changed.split(";")):
        if key not in {**COMPILED_DEFAULTS, **process} or key not in project or BLOCKED.search(key):
            continue
        value = project[key]
        ours, theirs = process.get("print_extruder_variant"), project.get("print_extruder_variant")
        if isinstance(value, list) and isinstance(process.get(key), list) and ours and theirs and len(value) == len(theirs):
            value = [value[theirs.index(n)] if n in theirs else process[key][i] for i, n in enumerate(ours)]
        process[key] = value
        taken[key] = value
    return taken


def config_block(gcode):
    block = gcode.split("; CONFIG_BLOCK_START", 1)[-1].split("; CONFIG_BLOCK_END", 1)[0]
    return dict(re.findall(r"^; (\S+) = (.*)$", block, re.M))


def not_applied(applied, config):
    """Settings whose value in the finished G-code differs from the request."""
    def values(text):
        out = []
        for part in re.split(r"[,;]", text):
            part = part.strip().strip('"')
            try:
                out.append(float(part.rstrip("%")))
            except ValueError:
                out.append(part)
        return set(out)
    wrong = []
    for key, value in applied.items():
        wanted = values(",".join(value) if isinstance(value, list) else value)
        if not wanted <= values(config.get(key, "missing")):
            wrong.append(f"{key} (is {config.get(key, 'missing')[:60]})")
    return wrong


def slice_model(req):
    inputs, output, plate = req["inputs"], req["output"], int(req.get("plate", 1))
    trays, slots = req["trays"], req["slots"]
    project = read_project(inputs[0]) if inputs[0].lower().endswith(".3mf") else {}
    # The designer's preset for another printer ("0.16mm High Quality @BBL X1C") has a P2S counterpart of the same name.
    designed_with = str(project.get("print_settings_id") or "")
    counterpart = designed_with.split(" @")[0] + " @BBL P2S"
    if not req.get("process") and req.get("keep_designer_settings", True) and counterpart in process_names():
        req = {**req, "process": counterpart}
    machine, process_name = resolve(MACHINE), pick_process(req.get("process"))
    process = resolve(process_name)
    colours = project.get("filament_colour") or []
    if colours and len(colours) != len(trays):
        types = project.get("filament_type") or []
        listed = "; ".join(f"{i + 1}: {types[i] if i < len(types) else '?'} {c}" for i, c in enumerate(colours))
        raise Problem(f"This project has {len(colours)} filaments ({listed}). Give trays one entry for each, in that order.")
    designer = designer_settings(project, process) if req.get("keep_designer_settings", True) else {}
    applied, filament_applied = {}, {}
    apply(process, req.get("settings") or {}, applied, "process")

    with tempfile.TemporaryDirectory(prefix="slice-") as tmp:
        def write(name, data):
            path = os.path.join(tmp, name)
            with open(path, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
            return path

        filaments, chosen = [], []
        for i, tray in enumerate(trays):
            slot = slots.get(str(tray))
            if not slot:
                raise Problem(f"AMS tray {tray} is empty or unknown. Loaded: {', '.join(sorted(slots)) or 'none'}")
            name = filament_profile(slot["id"])
            profile = resolve(name)
            apply(profile, req.get("filament_settings") or {}, filament_applied, "filament")
            profile["name"] = f"{name} #{i + 1}"
            profile["filament_colour"] = [slot["colour"]]
            filaments.append(write(f"filament{i}.json", profile))
            chosen.append({"tray": tray, "profile": name, "colour": slot["colour"]})

        command = [os.path.join(ROOT, "AppRun"), "--debug", "3", "--slice", str(plate), "--curr-bed-type", "Textured PEI Plate",
                   "--load-settings", ";".join([write("machine.json", machine), write("process.json", process)]),
                   "--load-filaments", ";".join(filaments), "--outputdir", tmp, "--export-3mf", "out.3mf"]
        for axis, option in (("x", "--rotate-x"), ("y", "--rotate-y"), ("z", "--rotate")):
            if (req.get("rotate") or {}).get(axis):
                command += [option, str(req["rotate"][axis])]
        if req.get("scale"):
            command += ["--scale", str(req["scale"])]
        moved = bool(req.get("rotate") or req.get("scale") or req.get("auto_orient"))
        if moved or len(inputs) > 1 or not inputs[0].lower().endswith(".3mf"):
            command += ["--arrange", "1", "--orient", "1" if req.get("auto_orient") else "0"]
            command += ["--ensure-on-bed"]
        try:
            run = subprocess.run(command + inputs, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=TIMEOUT)
        except subprocess.TimeoutExpired:
            raise Problem("Slicing took too long and was stopped.")
        log = run.stdout.decode(errors="replace")
        try:
            with open(os.path.join(tmp, "result.json")) as f:
                result = json.load(f)
        except (OSError, ValueError):
            raise Problem(f"Bambu Studio stopped without a result (exit {run.returncode}): {log[-600:]}")
        if result.get("return_code") != 0:
            raise Problem(f"Bambu Studio: {result.get('error_string')}")

        sliced = os.path.join(tmp, "out.3mf")
        with zipfile.ZipFile(sliced) as z:
            gcode = z.read(f"Metadata/plate_{plate}.gcode").decode(errors="replace")
        used = sorted({int(t) for t in re.findall(r"^T(\d+)$", gcode, re.M)} - {65535})
        tower = re.search(r"has_wipe_tower (\d)", log)
        problems = []
        if "P2S start gcode" not in gcode:
            problems.append("the P2S start routine is missing")
        if len(used) > 1 and not re.search(r"^M620 S\d", gcode, re.M):
            problems.append("filament changes are missing")
        if len(used) > 1 and (not tower or tower.group(1) != "1"):
            problems.append("the prime tower is missing")
        if len(filaments) > 1 and "map all the filaments to the same one" in log:
            problems.append("filaments were merged")
        config = config_block(gcode)
        wrong = not_applied({**applied, **filament_applied}, config)
        if wrong:
            problems.append("settings were not applied: " + ", ".join(wrong))
        if problems:
            raise Problem("The sliced file failed its checks: " + "; ".join(problems) + ".")

        import gcode_preview, support_check, thumb_gcode
        colour_list = [c["colour"] for c in chosen]
        thumb_gcode.main(sliced, colour_list, plate)
        preview = os.path.join(tmp, "preview.png")
        gcode_preview.main(sliced, preview, colour_list, plate)
        images = {"preview": preview}
        floating = support_check.analyse(sliced, plate)
        if floating:
            images["support_check"] = os.path.join(tmp, "support.png")
            support_check.render(sliced, floating, images["support_check"], plate)
        encoded = {}
        for name, path in images.items():
            import base64
            with open(path, "rb") as f:
                encoded[name] = base64.b64encode(f.read()).decode()
        os.makedirs(os.path.dirname(output), exist_ok=True)
        with open(sliced, "rb") as source, open(output + ".part", "wb") as target:
            target.write(source.read())
        os.replace(output + ".part", output)

    header = lambda pattern: (re.search(pattern, gcode) or [None, None])[1]
    return {
        "process": process_name, "designed_with": designed_with or None, "plate_index": plate - 1, "ams_mapping": trays, "filaments": chosen,
        "used_filaments": [u + 1 for u in used] or [1],
        "time": header(r"total estimated time: ([^\n;]+)"), "weight_g": header(r"; total filament weight \[g\] : ([^\n]+)"),
        "layers": header(r"; total layer number: (\d+)"), "supports": config.get("enable_support") == "1",
        "designer_settings": designer, "settings": applied, "filament_settings": filament_applied,
        "support_check": {"ok": not floating, "findings": [{"z_mm": z, "area_mm2": round(a, 1)} for z, a, _ in floating[:20]]},
        "images": encoded,
    }


def list_settings(req):
    words = req.get("query", "").lower().split()
    process = {**COMPILED_DEFAULTS, **resolve(pick_process(req.get("process")))}
    found = {"processes": process_names(), "process_settings": {}, "filament_settings": {}}
    sources = [("process_settings", process)]
    if req.get("filament_id"):
        name = filament_profile(req["filament_id"])
        found["filament_profile"] = name
        sources.append(("filament_settings", resolve(name)))
    for group, profile in sources:
        for key in sorted(profile):
            if key not in META and not BLOCKED.search(key) and all(w in key.lower() for w in words):
                found[group][key] = profile[key]
    return found


if __name__ == "__main__":
    request = json.load(sys.stdin)
    try:
        with contextlib.redirect_stdout(sys.stderr):  # helpers print; stdout carries only the reply
            reply = {"slice": slice_model, "settings": list_settings}[request["action"]](request)
    except Problem as problem:
        reply = {"error": str(problem)}
    print(json.dumps(reply, ensure_ascii=False))
