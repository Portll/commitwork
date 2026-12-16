# Annotated fixture for manifests/semgrep-lifetime/resource-lifetime.yaml. Read by a scanner, never compiled or run.
import json
import os
import socket

def leaky():
    # ruleid: cw-acquire-never-released-python
    f = open("a")
    return f.read()
def managed():
    # ok: cw-acquire-never-released-python, cw-acquire-read-never-released-python, cw-release-skipped-python, cw-release-skipped-in-loop-python
    with open("a") as f:
        return f.read()
def fin():
    # ok: cw-acquire-never-released-python, cw-acquire-read-never-released-python, cw-release-skipped-python, cw-release-skipped-in-loop-python
    f = open("a")
    try:
        return f.read()
    finally:
        f.close()
def factory():
    # ok: cw-acquire-never-released-python, cw-acquire-read-never-released-python, cw-release-skipped-python, cw-release-skipped-in-loop-python
    f = open("a")
    return f
def early(b):
    # ruleid: cw-release-skipped-python
    f = open("a")
    if b:
        return 0
    f.close()
    return 1
def handoff(pool):
    # ok: cw-acquire-never-released-python, cw-acquire-read-never-released-python, cw-release-skipped-python, cw-release-skipped-in-loop-python
    f = open("a")
    pool.own(f)

class K:
    def __init__(self):
        # ok: cw-acquire-never-released-python, cw-acquire-read-never-released-python, cw-release-skipped-python, cw-release-skipped-in-loop-python
        self.s = socket.socket()
def branch(p, q):
    if p:
        # ok: cw-acquire-never-released-python, cw-acquire-read-never-released-python, cw-release-skipped-python, cw-release-skipped-in-loop-python
        f = open(p)
    else:
        # ok: cw-acquire-never-released-python, cw-acquire-read-never-released-python, cw-release-skipped-python, cw-release-skipped-in-loop-python
        f = open(q)
    f.write("x")
    f.close()
def in_except(p):
    try:
        # ok: cw-acquire-never-released-python, cw-acquire-read-never-released-python, cw-release-skipped-python, cw-release-skipped-in-loop-python
        s = socket.socket()
        s.connect(p)
    except OSError:
        s.close()
        raise
    s.close()
def in_else(p):
    try:
        # ok: cw-acquire-never-released-python, cw-acquire-read-never-released-python, cw-release-skipped-python, cw-release-skipped-in-loop-python
        f = open(p)
    except OSError:
        pass
    else:
        d = f.read()
        f.close()
def loop(p):
    n = 0
    # ruleid: cw-acquire-never-released-python
    f = open(p)
    for line in f:
        n += 1
    return n
def nested(p):
    if p:
        # ruleid: cw-acquire-never-released-python
        f = open(p)
        d = f.read()
        print(d)
def parse(p):
    # ruleid: cw-acquire-read-never-released-python
    f = open(p)
    return json.load(f)
def parse_ok(p):
    # ok: cw-acquire-never-released-python, cw-acquire-read-never-released-python, cw-release-skipped-python, cw-release-skipped-in-loop-python
    f = open(p)
    d = json.load(f)
    f.close()
    return d

def port(n):
    for i in range(n):
        # ruleid: cw-release-skipped-in-loop-python
        s = socket.socket()
        try:
            s.bind(("", i))
        except OSError as exc:
            if exc.errno == 98:
                continue
            raise
        else:
            return s, i
def port_ok(n):
    for i in range(n):
        # ok: cw-acquire-never-released-python, cw-acquire-read-never-released-python, cw-release-skipped-python, cw-release-skipped-in-loop-python
        s = socket.socket()
        try:
            s.bind(("", i))
        except OSError as exc:
            s.close()
            continue
        else:
            return s, i
def closed_first(b):
    # ok: cw-acquire-never-released-python, cw-acquire-read-never-released-python, cw-release-skipped-python, cw-release-skipped-in-loop-python
    f = open("a")
    if b:
        f.close()
        return 0
    f.close()
def fin(b):
    # ok: cw-acquire-never-released-python, cw-acquire-read-never-released-python, cw-release-skipped-python, cw-release-skipped-in-loop-python
    f = open("a")
    try:
        if b:
            return 0
    finally:
        f.close()
def daemon():
    # ok: cw-acquire-never-released-python, cw-acquire-read-never-released-python, cw-release-skipped-python, cw-release-skipped-in-loop-python
    n = open("/dev/null", "w")
    os.dup2(n.fileno(), 1)
