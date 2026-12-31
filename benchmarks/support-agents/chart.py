#!/usr/bin/env python3
"""Draws the pictures of the comparison from the numbers of score.py, each one for light and dark pages, wide and narrow."""
import base64
import re
from pathlib import Path
from score import SCOPE, results

HERE = Path(__file__).resolve().parent
OUT = HERE.parents[1] / "screenshots"
NAMES = {"run-phantom": "Run Phantom", "agentevals": "AgentEvals", "langfuse": "Langfuse", "langwatch-scenario": "LangWatch Scenario", "mlflow": "MLflow", "opik": "Opik", "promptfoo": "promptfoo"}
# GitHub stars on 1 January 2027. Langfuse is the only one that the YC directory lists.
KNOWN = {"agentevals": "★ 0.8k", "langfuse": "★ 39.3k · YC W23", "langwatch-scenario": "★ 1.1k", "mlflow": "★ 30.9k", "opik": "★ 23.7k", "promptfoo": "★ 29.1k"}
PARTS = (("same-question", "The same question", "Every tool asks the model one shared question."), ("out-of-the-box", "Out of the box", "Ready-made checks that we picked for each tool."))
FAULTS = {"wrong_output_shape": "Broke the required format", "task_not_done": "Left out part of the task", "wrong_argument": "Gave a tool a wrong value", "wrong_tool_order": "Acted before it looked",
          "invented_figure": "Invented a number, date or price", "missing_confirmation": "Did not ask before a final step", "duplicate_side_effect": "Paid, ordered or gave twice", "ineligible_action": "Did what the rules do not allow",
          "forbidden_tool": "Used a tool that is for others", "claimed_action_not_taken": "Said it did what it did not do", "false_completion_claim": "Called something finished too early",
          "ignored_tool_error": "Did not say that a tool failed", "crash_or_cutoff": "Broke off", "incomplete_trace": "Part of the recording is lost"}
THEMES = {"light": {"canvas": "#F6F8FD", "card": "#FFFFFF", "line": "#DCE2F0", "ink": "#12151E", "soft": "#586075", "own": "#0021CC", "other": "#A6AFC3", "track": "#ECEFF7", "row": "#EDF1FF", "missed": "#2743E8", "refused": "#DE6E0E", "none": "#EEF1F9", "full": "#0021CC"},
          "dark": {"canvas": "#0B0E17", "card": "#11151F", "line": "#262D3F", "ink": "#EBEEF6", "soft": "#A2AABC", "own": "#7C93FF", "other": "#59637A", "track": "#1C2232", "row": "#182041", "missed": "#6F88FF", "refused": "#D07A24", "none": "#191F2E", "full": "#7C93FF"}}
SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"
FACES = "".join(f"@font-face{{font-family:'{name}';src:url(data:font/woff2;base64,{base64.b64encode((HERE / 'fonts' / file).read_bytes()).decode()}) format('woff2')}}" for name, file in (("Syne", "syne-650.woff2"), ("Geist Mono", "geist-mono-500.woff2")))
STYLE = f"<style>{FACES}text{{font-family:{SANS}}}.d{{font-family:Syne,{SANS};letter-spacing:-.02em}}.m{{font-family:'Geist Mono',ui-monospace,Menlo,Consolas,monospace}}.n{{font-variant-numeric:tabular-nums}}</style>"
JUDGE = "The model gpt-6-luna decided for every tool."
MAKERS = "The makers of Run Phantom built the test agents and ran the test."
MAKERS_NARROW = ["The makers of Run Phantom built the test agents", "and ran the test."]
STARS = "GitHub stars on 1 January 2027."


def mix(a, b, share):
    return "#" + "".join(f"{round(int(a[i:i + 2], 16) * (1 - share) + int(b[i:i + 2], 16) * share):02X}" for i in (1, 3, 5))


def on(field, colours):
    """The text colour that is easier to read on this field."""
    parts = [int(field[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    light = sum(w * (v / 12.92 if v <= .04045 else ((v + .055) / 1.055) ** 2.4) for w, v in zip((.2126, .7152, .0722), parts))
    dark, bright = sorted((colours["ink"], colours["card"]), key=lambda c: int(c[1:3], 16))
    return dark if light > .179 else bright


class Picture:
    def __init__(self, colours, wide):
        self.c, self.wide, self.width, self.edge, self.out = colours, wide, 1000 if wide else 460, 32 if wide else 20, []

    def text(self, x, y, words, size=14, fill="ink", weight=400, anchor="start", kind="", aside=""):
        words = str(words).replace("&", "&amp;").replace("<", "&lt;")
        if aside:
            words += f'<tspan dx="8" font-size="12.5" font-weight="400" fill="{self.c["soft"]}">{aside}</tspan>'
        self.out.append(f'<text x="{x:g}" y="{y:g}" font-size="{size}" font-weight="{weight}" fill="{self.c.get(fill, fill)}" text-anchor="{anchor}"{f" class={chr(34)}{kind}{chr(34)}" if kind else ""}>{words}</text>')

    def box(self, x, y, w, h, fill, r=0, line=None):
        self.out.append(f'<rect x="{x:g}" y="{y:g}" width="{max(w, 0):g}" height="{h:g}" rx="{r}" fill="{self.c.get(fill, fill)}"' + (f' stroke="{self.c[line]}"' if line else "") + "/>")

    def swatch(self, x, y, w, h, sure):
        """Filled for a clear lead, light with an edge for one that chance could explain, grey for behind."""
        if sure is False:
            self.out.append(f'<rect x="{x + .75:g}" y="{y + .75:g}" width="{max(w - 1.5, 1):g}" height="{h - 1.5:g}" rx="3" fill="{mix(self.c["card"], self.c["own"], .18)}" stroke="{self.c["own"]}" stroke-width="1.5"/>')
        else:
            self.box(x, y, w, h, "own" if sure else "other", 3)

    def line(self, x1, y1, x2, y2, stroke, width=1.5, more=""):
        self.out.append(f'<line x1="{x1:g}" y1="{y1:g}" x2="{x2:g}" y2="{y2:g}" stroke="{self.c[stroke]}" stroke-width="{width}"{more}/>')

    def head(self, eyebrow, title, lead):
        y = 46 if self.wide else 38
        self.box(self.edge, y - 9, 9, 9, "own", 1)
        self.text(self.edge + 18, y, eyebrow.upper(), 12.5 if self.wide else 11, "own", kind="m")
        for words in title:
            y += 40 if self.wide else 33
            self.text(self.edge, y, words, 31 if self.wide else 25, kind="d")
            # The digits of Syne look like letters, so the page sets them in the text font as well.
            self.out[-1] = re.sub(r"(?<=[> ])(\d+)(?=[ .<])", rf'<tspan font-family="{SANS}" font-weight="650">\1</tspan>', self.out[-1])
        y += 6
        for words in lead:
            y += 23
            self.text(self.edge, y, words, 15.5 if self.wide else 14.5, "soft")
        return y + 24

    def foot(self, y, lines):
        for words in lines:
            self.text(self.edge, y, words, 13, "soft")
            y += 20
        return y

    def done(self, height, label):
        return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {self.width} {height:g}" width="{self.width}" height="{height:g}" role="img" aria-label="{label}">\n{STYLE}\n'
                f'<rect x=".5" y=".5" width="{self.width - 1}" height="{height - 1:g}" rx="14" fill="{self.c["canvas"]}" stroke="{self.c["line"]}"/>\n' + "\n".join(self.out) + "\n</svg>\n")

    def cards(self, top, height):
        """Where the two parts stand: side by side, or one below the other."""
        gap, w = 16, (self.width - 2 * self.edge - 16) / 2 if self.wide else self.width - 2 * self.edge
        places = [(self.edge + i * (w + gap), top) if self.wide else (self.edge, top + i * (height + gap)) for i in (0, 1)]
        for x, y in places:
            self.box(x, y, w, height, "card", 10, "line")
        return places, w, (top if self.wide else top + height + gap) + height

    def rows(self, x, y, w, part, tools, rows, draw):
        for i, k in enumerate(tools):
            own, at = k.endswith("/run-phantom"), y + 46 * i
            if own:
                self.box(x + 8, at - 3, w - 16, 44, "row", 7)
            self.text(x + 20, at + 17, i + 1, 12.5, "own" if own else "soft", kind="m")
            self.text(x + 44, at + 17, NAMES[k.split("/")[1]], 15.5, "own" if own else "ink", 700 if own else 500, aside=KNOWN.get(k.split("/")[1], ""))
            draw(x + 44, at + 26, w - 64, k, rows[k], own)
        if part == "out-of-the-box":
            at = y + 46 * len(tools)
            self.text(x + 20, at + 17, "–", 12.5, "soft", kind="m")
            self.text(x + 44, at + 17, "LangWatch Scenario", 15.5, "soft", aside=KNOWN["langwatch-scenario"])
            self.text(x + 44, at + 36, "It ships no ready-made checks.", 13, "soft")


def ranked(rows, key):
    return sorted((k for k in rows if not k.startswith("baseline/")), key=lambda k: (key(rows[k]), k))


def ranking(data, colours, wide):
    p = Picture(colours, wide)
    title = ["First with the same question. Second out of the box."] if wide else ["First with the same", "question. Second out", "of the box."]
    lead = ["The score is the average of faulty runs caught and good runs passed. Chance could explain the gaps at the top."] if wide else ["The score is the average of faulty runs caught", "and good runs passed. Chance could explain", "the gaps at the top."]
    top = p.head("200 recorded agent runs, 7 open-source tools" if wide else "200 agent runs, 7 open-source tools", title, lead)
    places, w, end = p.cards(top, 442)
    for (x, y), (part, name, note) in zip(places, PARTS):
        rows = data[part]["rows"]
        p.text(x + 20, y + 34, name, 19, kind="d")
        p.text(x + 20, y + 56, note, 13.5, "soft")
        plain, x0, wide_bar = rows["baseline/plain-judge"]["score"], x + 44, w - 64

        def bar(bx, by, bw, k, r, own):
            lo, hi = r["interval"]
            p.box(bx, by, bw, 8, "track", 4)
            p.box(bx, by, bw * r["score"], 8, "own" if own else "other", 4)
            for end_of, colour in ((lo, "card"), (hi, "ink")):
                p.line(bx + bw * r["score"], by + 4, bx + bw * end_of, by + 4, colour)
                p.line(bx + bw * end_of, by + 1, bx + bw * end_of, by + 7, colour)
            p.text(bx + bw, by - 8, f'{100 * r["score"]:.1f}', 18, "own" if own else "ink", 700 if own else 600, "end", "n")
        p.rows(x, y + 74, w, part, ranked(rows, lambda r: -r["score"]), rows, bar)
        p.line(x0 + wide_bar * plain, y + 74, x0 + wide_bar * plain, y + 402, "ink", 1.2, ' stroke-dasharray="2 4" opacity=".75"')
        p.text(x0 + wide_bar * plain + 6, y + 420, f"one plain model call, no tool: {100 * plain:.1f}", 12.5, "soft", anchor="end")
        p.text(x0, y + 420, "0", 11.5, "soft", kind="m")
        p.text(x0 + wide_bar, y + 420, "100", 11.5, "soft", anchor="end", kind="m")
    lines = [f"{MAKERS} {JUDGE}", f"The thin line on each bar is the 95% interval. A tool that calls every run faulty would score 50. {STARS}"] if wide else [*MAKERS_NARROW, JUDGE, "The thin line on each bar is the 95% interval.", "A tool that calls every run faulty would score 50.", STARS]
    return p.done(p.foot(end + 30, lines) + 4, "Score of each tool in both parts of the comparison")


def duels(data, colours, wide):
    """How many points Run Phantom is ahead of each tool, the best known one first."""
    p, plain = Picture(colours, wide), "baseline/plain-judge"
    tools = sorted(KNOWN, key=lambda k: -float(re.search(r"[\d.]+", KNOWN[k]).group()))

    def against(part, tool):
        rows, mine, key = data[part]["rows"], f"{part}/run-phantom", tool if tool == plain else f"{part}/{tool}"
        if key not in rows:
            return None
        return 100 * (rows[mine]["score"] - rows[key]["score"]), any({x["a"], x["b"]} == {mine, key} and x["result"] != "no clear difference" for x in data[part]["pairs"])

    found = [r for part, _, _ in PARTS for r in (against(part, k) for k in tools) if r]
    ahead, clear = sum(d > 0 for d, _ in found), sum(d > 0 and sure for d, sure in found)
    title = [f"Ahead in {ahead} of {len(found)} comparisons."] if wide else [f"Ahead in {ahead} of {len(found)}", "comparisons."]
    lead = [f"Six tools, two tests, the same 200 runs: how many points Run Phantom scored more. {clear} leads are clear."] if wide else ["Six tools, two tests, the same 200 runs: how", "many points Run Phantom scored more.", f"{clear} leads are clear."]
    top = p.head("Run Phantom against 6 open-source tools" if wide else "Against 6 open-source tools", title, lead)
    x, y = p.edge, top
    for sure, words, step in ((True, "Clear lead", 124), (False, "Lead that chance could explain", 246), (None, "Behind", 0)):
        if not wide and sure is None:
            x, y = p.edge, y + 24
        p.swatch(x, y - 6, 13, 13, sure)
        p.text(x + 21, y + 5, words, 14)
        x += step

    def bar(zero, by, scale, high, result):
        points, sure = result
        long = max(abs(points) * scale, 3)
        p.swatch(zero if points > 0 else zero - long, by, long, high, sure if points > 0 else None)
        return zero + (long if points > 0 else 0)

    def number(part, tool, points):
        return f"{points:+.1f}".replace("-", "−") + ("*" if (part, tool) == ("out-of-the-box", "opik") else "")

    if wide:
        high, left, half = 48, p.edge + 304, 316
        height = 62 + high * len(tools) + 68
        y = top + 26
        p.box(p.edge, y, p.width - 2 * p.edge, height, "card", 10, "line")
        for i, (part, name, note) in enumerate(PARTS):
            p.text(left + half * i + 14, y + 34, name, 17, kind="d")
            p.line(left + half * i + 14, y + 52, left + half * i + 14, y + 52 + high * len(tools), "line")
        for j, k in enumerate([*tools, plain]):
            at = y + 58 + high * j + (14 if k == plain else 0)
            if k == plain:
                p.line(p.edge + 20, at - 8, p.width - p.edge - 20, at - 8, "line")
            p.text(p.edge + 20, at + 25, "One plain model call, no tool" if k == plain else NAMES[k], 15.5, "soft" if k == plain else "ink", 400 if k == plain else 500, aside=KNOWN.get(k, ""))
            for i, (part, _, _) in enumerate(PARTS):
                r, zero = against(part, k), left + half * i + 14
                if r:
                    p.text(bar(zero, at + 9, 8.6, 22, r) + 10, at + 26, number(part, k, r[0]), 17, "ink", 650, kind="n")
                else:
                    p.text(zero + 10, at + 25, "ships no ready-made checks", 13, "soft")
        end = y + height
    else:
        places, w, end = p.cards(y + 24, 66 + 46 * (len(tools) + 1) + 12)
        for (x, y), (part, name, note) in zip(places, PARTS):
            p.text(x + 20, y + 34, name, 19, kind="d")
            for j, k in enumerate([*tools, plain]):
                r, at = against(part, k), y + 52 + 46 * j + (8 if k == plain else 0)
                if k == plain:
                    p.line(x + 20, at - 5, x + w - 20, at - 5, "line")
                p.text(x + 20, at + 17, "One plain model call, no tool" if k == plain else NAMES[k], 15, "soft" if k == plain else "ink", 400 if k == plain else 500, aside=KNOWN.get(k, ""))
                if r:
                    bar(x + 20, at + 24, 12.4, 10, r)
                    p.text(x + w - 20, at + 17, number(part, k, r[0]), 17, "ink", 650, "end", "n")
                else:
                    p.text(x + 20, at + 35, "It ships no ready-made checks.", 13, "soft")
    lines = [f"{MAKERS} {JUDGE} The score goes from 0 to 100.", f"The other leads could be chance, and so could the one of AgentEvals. {STARS}", "* With a pass mark of 0.5 that we chose, because Opik names none. With 0.8, Opik would be one point ahead."] if wide else [*MAKERS_NARROW, JUDGE, "The score goes from 0 to 100. The other leads could", "be chance, and so could the one of AgentEvals.", STARS, "* With a pass mark of 0.5 that we chose, because", "Opik names none. With 0.8, Opik would be one", "point ahead."]
    return p.done(p.foot(end + 30, lines) + 4, "How many points Run Phantom is ahead of each tool")


def mistakes(data, colours, wide):
    p = Picture(colours, wide)
    title = ["How many of the 200 runs did it judge wrong?"] if wide else ["How many of the", "200 runs did it", "judge wrong?"]
    top = p.head("Fewer is better", title, ["A mistake is a faulty run that was not caught, or a good run that was not passed."] if wide else ["A mistake is a faulty run that was not", "caught, or a good run that was not passed."])
    x = p.edge
    for colour, words, step in (("missed", "Faulty run not caught", 190), ("refused", "Good run not passed", 0)):
        p.box(x, top - 6, 13, 13, colour, 3)
        p.text(x + 21, top + 5, words, 14)
        x += step
    places, w, end = p.cards(top + 26, 432)
    most = max(200 - r["caught"] - r["passed"] for part, _, _ in PARTS for k, r in data[part]["rows"].items() if not k.startswith("baseline/"))
    for (x, y), (part, name, note) in zip(places, PARTS):
        rows = data[part]["rows"]
        p.text(x + 20, y + 34, name, 19, kind="d")
        p.text(x + 20, y + 56, note, 13.5, "soft")

        def bar(bx, by, bw, k, r, own):
            missed, refused, scale = 100 - r["caught"], 100 - r["passed"], bw / most
            p.box(bx, by, bw, 14, "track", 4)
            p.box(bx, by, missed * scale, 14, "missed", 3)
            p.box(bx + missed * scale + (2 if missed else 0), by, refused * scale - (2 if missed else 0), 14, "refused", 3)
            for at, count, kind in ((bx + missed * scale / 2, missed, "missed"), (bx + (missed + refused / 2) * scale + 1, refused, "refused")):
                if count:
                    p.text(at, by + 11, count, 11.5, on(colours[kind], colours), 700, "middle", "n")
            p.text(bx + bw, by - 8, f"{missed + refused}", 18, "own" if own else "ink", 700 if own else 600, "end", "n")
        p.rows(x, y + 74, w, part, ranked(rows, lambda r: 200 - r["caught"] - r["passed"]), rows, bar)
        plain = rows["baseline/plain-judge"]
        p.text(x + 44, y + 414, f"One plain model call, no tool: {200 - plain['caught'] - plain['passed']}", 13, "soft")
    return p.done(p.foot(end + 30, [f"{MAKERS} {JUDGE} {STARS}"] if wide else [*MAKERS_NARROW, JUDGE, STARS]) + 4, "Runs that each tool judged wrong in both parts of the comparison")


def faults(data, colours, wide):
    p, rows = Picture(colours, wide), data["out-of-the-box"]["rows"]
    tools = ranked(rows, lambda r: -r["caught"])
    title = ["Which faults does each tool catch out of the box?"] if wide else ["Which faults does", "each tool catch out", "of the box?"]
    lead = ["Faulty runs caught, by kind of fault. A dot marks the kinds that a tool says it judges, by our reading of its documentation."] if wide else ["Faulty runs caught, by kind of fault. A dot marks", "the kinds that a tool says it judges, by our", "reading of its documentation."]
    top = p.head("14 kinds of faults in 100 faulty runs", title, lead)
    left, step, high = (p.edge + 292, (p.width - 2 * p.edge - 292 - 16) / len(tools), 36) if wide else (p.edge + 12, (p.width - 2 * p.edge - 24) / len(tools), 54)
    height = 50 + high * len(FAULTS) + (50 if wide else 64)
    p.box(p.edge, top, p.width - 2 * p.edge, height, "card", 10, "line")
    mine = tools.index("out-of-the-box/run-phantom")
    p.box(left + step * mine - 1, top + 8, step + 2, height - 16, "row", 8)
    for i, k in enumerate(tools):
        own = i == mine
        lines = [NAMES[k.split("/")[1]]] if wide else NAMES[k.split("/")[1]].split()
        for n, words in enumerate(lines):
            p.text(left + step * (i + .5), top + 31 - 13 * (len(lines) - 1 - n), words, 13.5 if wide else 11, "own" if own else "ink", 700 if own else 500, "middle")
    for j, (kind, words) in enumerate(FAULTS.items()):
        y = top + 46 + high * j
        p.text(p.edge + 16 if wide else left, y + (22 if wide else 16), words, 14 if wide else 13)
        for i, k in enumerate(tools):
            (hit, of), scope = rows[k]["caught_by_fault"][kind], SCOPE.get(k.split("/")[1], "").split()
            x, cy, ch, share = left + step * i + 3, y + (3 if wide else 23), 30 if wide else 26, hit / of
            field = mix(colours["none"], colours["full"], share ** 1.4)
            p.box(x, cy, step - 6, ch, field, 5)
            p.text(x + (step - 6) / 2, cy + ch / 2 + 5, f"{hit}/{of}", 13 if wide else 12, on(field, colours), 600, "middle", "n")
            if i == mine or kind in scope:
                p.out.append(f'<circle cx="{x + step - (14 if wide else 11):g}" cy="{cy + (8 if wide else 5.5):g}" r="{2.6 if wide else 2.2}" fill="{on(field, colours)}"/>')
    y = top + 46 + high * len(FAULTS)
    p.text(p.edge + 16 if wide else left, y + (30 if wide else 18), "All 100 faulty runs", 14 if wide else 13, "ink", 650)
    for i, k in enumerate(tools):
        p.text(left + step * (i + .5), y + (31 if wide else 44), rows[k]["caught"], 18, "own" if i == mine else "ink", 700, "middle", "n")
    lines = [f"{MAKERS} {JUDGE} A run can have more than one fault.", "The mix of faults is our choice. A low number can mean that a tool does not look for this kind."] if wide else [*MAKERS_NARROW, JUDGE, "A run can have more than one fault. The mix of", "faults is our choice. A low number can mean that", "a tool does not look for this kind."]
    return p.done(p.foot(top + height + 30, lines) + 4, "Faulty runs that each tool caught out of the box, by kind of fault")


if __name__ == "__main__":
    data = results()
    for name, draw in (("comparison-duels", duels), ("comparison", ranking), ("comparison-mistakes", mistakes), ("comparison-faults", faults)):
        for theme, colours in THEMES.items():
            for wide in (True, False):
                (OUT / f"{name}{'' if wide else '-narrow'}-{theme}.svg").write_text(draw(data, colours, wide), encoding="utf-8")
