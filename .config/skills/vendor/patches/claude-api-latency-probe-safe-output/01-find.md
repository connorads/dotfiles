        with open(args.json, "w", encoding="utf-8") as f:
            json.dump({"captures": [c[0] for c in captures], "results": out}, f, indent=2)
