// Annotated fixture for manifests/opengrep-classes/no-op-control.yaml (Java rules).
// A `mutation:` line marks the fixed twin of a flagged case: the same code with the fix applied.
public class NoOpControl {
    private Acl acl;
    private TokenVerifier verifier;

    // ruleid: cw-no-op-control-java
    public String sanitize(String input) {
        return input;
    }

    // mutation: cw-no-op-control-java
    // ok: cw-no-op-control-java
    public String sanitizeFixed(String input) {
        return input.replaceAll("[<>\"'&]", "");
    }

    // ruleid: cw-no-op-control-java
    public boolean isAuthorized(String user, String action) {
        return true;
    }

    // ruleid: cw-no-op-control-java
    public void checkPermission(String user, String perm) {
    }

    // ok: cw-no-op-control-java
    public boolean isAuthorizedFixed(String user, String action) {
        return acl.allows(user, action);
    }

    public boolean readToken(String token) {
        try {
            // ruleid: cw-swallowed-verify-java
            verifier.verify(token);
        } catch (Exception e) {
        }
        return true;
    }

    public boolean readTokenFixed(String token) {
        try {
            // mutation: cw-swallowed-verify-java
            // ok: cw-swallowed-verify-java
            verifier.verify(token);
        } catch (Exception e) {
            return false;
        }
        return true;
    }
}
