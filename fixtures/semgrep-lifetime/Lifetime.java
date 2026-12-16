// Annotated fixture for manifests/semgrep-lifetime/resource-lifetime.yaml. Read by a scanner, never compiled or run.
import java.io.*;

class B {
  // ruleid: cw-acquire-never-released-java
  int leaky() throws Exception { FileInputStream f = new FileInputStream("a"); return f.read(); }
  // ok: cw-acquire-never-released-java, cw-release-skipped-java, cw-lent-never-released-java
  int twr() throws Exception { try (FileInputStream f = new FileInputStream("a")) { return f.read(); } }
  // ok: cw-acquire-never-released-java, cw-release-skipped-java, cw-lent-never-released-java
  int fin() throws Exception { FileInputStream f = new FileInputStream("a"); try { return f.read(); } finally { f.close(); } }
  // ok: cw-acquire-never-released-java, cw-release-skipped-java, cw-lent-never-released-java
  InputStream factory() throws Exception { FileInputStream f = new FileInputStream("a"); return f; }
  // ruleid: cw-release-skipped-java
  int earlyExit(boolean b) throws Exception { FileInputStream f = new FileInputStream("a"); if (b) return 0; f.close(); return 1; }
  // ok: cw-acquire-never-released-java, cw-release-skipped-java, cw-lent-never-released-java
  void handoff(Pool p) throws Exception { FileInputStream f = new FileInputStream("a"); p.own(f); }
}

class B2 {
  // ok: cw-acquire-never-released-java, cw-release-skipped-java, cw-lent-never-released-java
  void multi() throws Exception { try (FileOutputStream f = new FileOutputStream("a"); Writer w = new OutputStreamWriter(f)) { w.write(1); } }
  // ok: cw-acquire-never-released-java, cw-release-skipped-java, cw-lent-never-released-java
  void wrapped() throws Exception { final FileOutputStream f = new FileOutputStream("a"); try (Writer w = new BufferedWriter(new OutputStreamWriter(f))) { w.write(1); } }
  // ok: cw-acquire-never-released-java, cw-release-skipped-java, cw-lent-never-released-java
  void cond(boolean b) throws Exception { FileInputStream f = new FileInputStream("a"); if (b) { f.close(); } else { f.close(); } }
  // ruleid: cw-acquire-never-released-java
  int raf() throws Exception { RandomAccessFile f = new RandomAccessFile("a", "r"); return f.read(); }
}

class Lend {
  // ruleid: cw-lent-never-released-java
  int use() throws Exception { FileInputStream f = new FileInputStream("a"); int n = 0; pump(f); return n; }
  static void pump(FileInputStream q) throws Exception { q.read(); }
}
class LendOk {
  // ok: cw-acquire-never-released-java, cw-release-skipped-java, cw-lent-never-released-java
  int use() throws Exception { FileInputStream f = new FileInputStream("a"); int n = 0; pump(f); return n; }
  static void pump(FileInputStream q) throws Exception { q.read(); q.close(); }
}
class Early {
  // ok: cw-acquire-never-released-java, cw-release-skipped-java, cw-lent-never-released-java
  int closed(boolean b) throws Exception { FileInputStream f = new FileInputStream("a"); if (b) { f.close(); return 0; } f.close(); return 1; }
  // ok: cw-acquire-never-released-java, cw-release-skipped-java, cw-lent-never-released-java
  int fin(boolean b) throws Exception { FileInputStream f = new FileInputStream("a"); try { if (b) { return 0; } } finally { f.close(); } return 1; }
}
