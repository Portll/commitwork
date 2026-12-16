// Annotated fixture for manifests/semgrep-lifetime/resource-lifetime.yaml. Read by a scanner, never compiled or run.
using System.IO;

// ruleid: cw-subscription-never-removed-csharp
class LeakyView { Hub hub; void Open() { hub.Changed += OnChanged; } void OnChanged(object s, object e) {} }
// ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
class TidyView { Hub hub; void Open() { hub.Changed += OnChanged; } void Shut() { hub.Changed -= OnChanged; } void OnChanged(object s, object e) {} }
class Files {
  // ruleid: cw-acquire-never-released-csharp
  int Leaky() { var f = new FileStream("a", FileMode.Open); return f.ReadByte(); }
  // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
  int Using() { using var f = new FileStream("a", FileMode.Open); return f.ReadByte(); }
  // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
  int Finally() { var f = new FileStream("a", FileMode.Open); try { return f.ReadByte(); } finally { f.Dispose(); } }
  // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
  FileStream Factory() { var f = new FileStream("a", FileMode.Open); return f; }
  // ruleid: cw-release-skipped-csharp
  int EarlyExit(bool b) { var f = new FileStream("a", FileMode.Open); if (b) return 0; f.Dispose(); return 1; }
  // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
  void Handoff(Pool p) { var f = new FileStream("a", FileMode.Open); p.Own(f); }
}

class Shapes {
  // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
  void Typed() { using FileStream f = new FileStream("a", FileMode.Open); f.ReadByte(); }
  // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
  void Block() { using (FileStream f = new FileStream("a", FileMode.Open)) { f.ReadByte(); } }
  // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
  async void Cfg() { var f = new FileStream("a", FileMode.Open); await using (f.ConfigureAwait(false)) { f.ReadByte(); } }
  // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
  object Framework() { FileStream f = new FileStream("a", FileMode.Open); return Wrap(f, "text"); }
  // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
  void Inner() { FileStream f = new FileStream("a", FileMode.Open); Pump(f); }
  // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
  string Wrapped() { var f = new FileStream("a", FileMode.Open); using (var r = new StreamReader(f)) { return r.ReadToEnd(); } }
  // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
  void Closed() { FileStream f = new FileStream("a", FileMode.Open); f.ReadByte(); f.Close(); }
  // ruleid: cw-acquire-never-released-csharp
  string Bad() { StreamReader r = new StreamReader("a"); string s = r.ReadToEnd(); return s; }
}
// ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
class Boot { void Go() { AppDomain.CurrentDomain.ProcessExit += OnExit; } void OnExit(object s, object e) {} }
// ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
class Fixed { void Go() { SystemEvents.PaletteChanged += OnP; } static void OnP(object s, object e) {} }
// ruleid: cw-subscription-never-removed-csharp
class Panel { void Go() { SystemEvents.PaletteChanged += OnP; } void OnP(object s, object e) {} }
// ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
class OneA { private static readonly Lazy<OneA> L = new Lazy<OneA>(() => new OneA()); void Go() { SystemEvents.PaletteChanged += OnP; } void OnP(object s, object e) {} }
// ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
class OneB { public static readonly OneB I = new OneB(); void Go() { SystemEvents.PaletteChanged += OnP; } void OnP(object s, object e) {} }
// ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
class OneC { public static OneC I { get; } = new OneC(); void Go() { SystemEvents.PaletteChanged += OnP; } void OnP(object s, object e) {} }

class Lend {
  // ruleid: cw-lent-never-released-csharp
  string Use() { StreamReader r = new StreamReader("a"); Pump(r, out string s); return s; }
  static void Pump(StreamReader q, out string s) { var t = q.ReadToEnd(); s = t; }
}
class LendOk {
  // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
  string Use() { StreamReader r = new StreamReader("a"); Pump(r, out string s); return s; }
  static void Pump(StreamReader q, out string s) { var t = q.ReadToEnd(); q.Dispose(); s = t; }
}
class Early {
  // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
  int Closed(bool b) { var f = new FileStream("a", FileMode.Open); if (b) { f.Dispose(); return 0; } f.Dispose(); return 1; }
  // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
  int Before(bool b) { if (b) return 0; var f = new FileStream("a", FileMode.Open); f.Dispose(); return 1; }
  string Over(string p) { using (FileStream s = new FileStream(p, FileMode.Open)) {
    // ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
    StreamReader r = new StreamReader(s);
    return r.ReadToEnd(); } }
}
// ruleid: cw-subscription-lifetime-unknown-csharp
class Row { public Row() { TrashService.StateChanged += OnState; } void OnState(object s, object e) {} }
// ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
class RowOk { public RowOk() { TrashService.StateChanged += OnState; } void Off() { TrashService.StateChanged -= OnState; } void OnState(object s, object e) {} }
// ok: cw-subscription-never-removed-csharp, cw-acquire-never-released-csharp, cw-release-skipped-csharp, cw-lent-never-released-csharp, cw-subscription-lifetime-unknown-csharp
class Page { Set folderSettings; public Page() { folderSettings.Changed += OnState; } protected override void Leave() { if (folderSettings is not null) { folderSettings.Changed -= OnState; } } void OnState(object s, object e) {} }
