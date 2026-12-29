"""Bounded, non-executing Python AST projection for ModuleCatalog.

Only definition names, import statements and source ranges are observed.
No imported module or inspected source is executed.
"""
import ast
import json
import re
import sys

MAX_SOURCE = 2 * 1024 * 1024
MAX_FACTS = 10000

def emit(value):
    print(json.dumps(value, ensure_ascii=True, separators=(",", ":")))

def main():
    if sys.version_info < (3, 10):
        emit({"status": "PARSER_UNAVAILABLE", "facts": []})
        return
    raw = sys.stdin.buffer.read(MAX_SOURCE + 1)
    if len(raw) > MAX_SOURCE:
        emit({"status": "COVERAGE_LIMIT_EXCEEDED", "facts": []})
        return
    # Python source files may carry a UTF-8 BOM. CPython parses it as encoding
    # metadata; retain its column in the original source coordinate without
    # altering the hashed/exported original bytes.
    has_bom = raw.startswith(b"\xef\xbb\xbf")
    text = raw.decode("utf-8-sig" if has_bom else "utf-8")
    lines = re.split(r"\r\n|\r|\n", text)
    def col(line, offset):
        return len(lines[line - 1].encode("utf-8")[:offset].decode("utf-8")) + 1 + int(has_bom and line == 1)
    def error_col(line, offset):
        return max(offset or 1, 1) + int(has_bom and line == 1)
    def node_record(node, kind, **extras):
        return {"kind":kind, "start_line":node.lineno, "start_column":col(node.lineno,node.col_offset),
                "end_line":node.end_lineno, "end_column":col(node.end_lineno,node.end_col_offset), **extras}
    try:
        tree = ast.parse(text, mode="exec")
    except SyntaxError as error:
        emit({"status":"PARSE_ERROR","facts":[],"parse_errors":[
            {"start_line":max(error.lineno or 1,1),"start_column":error_col(error.lineno or 1,error.offset),
             "end_line":max(error.end_lineno or error.lineno or 1,1),
             "end_column":error_col(error.end_lineno or error.lineno or 1,error.end_offset or error.offset)}]})
        return
    facts = []
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            facts.append(node_record(node, "function", name=node.name))
        elif isinstance(node, ast.ClassDef):
            facts.append(node_record(node, "class", name=node.name))
        elif isinstance(node, ast.Import):
            for alias in node.names:
                facts.append(node_record(node,"import",source=alias.name,imported_names=[alias.name]))
        elif isinstance(node, ast.ImportFrom):
            facts.append(node_record(node,"import",source="."*node.level+(node.module or ""),
                         imported_names=[alias.name for alias in node.names]))
        if len(facts) > MAX_FACTS:
            emit({"status":"COVERAGE_LIMIT_EXCEEDED","facts":[]})
            return
    emit({"status":"ANALYZED","facts":facts})

if __name__ == "__main__":
    main()
