// Annotated fixture for manifests/semgrep-classes/memory-bounds.yaml.
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <stdexcept>
#include <vector>

struct Node { int id; };
struct Graph { void insert(Node* n); };

void buildGrowing(Graph& g, int count) {
    std::vector<Node> nodes;
    nodes.resize(count);
    for (int i = 0; i < count; i++) {
        nodes.push_back(Node{i});
        // ruleid: cw-pointer-into-growing-vector-cpp
        Node *ptr = &(nodes[nodes.size() - 1]);
        g.insert(ptr);
    }
}

void buildReserved(Graph& g, int count) {
    std::vector<Node> nodes;
    nodes.reserve(count);
    for (int i = 0; i < count; i++) {
        nodes.push_back(Node{i});
        // ok: cw-pointer-into-growing-vector-cpp
        Node *ptr = &nodes.back();
        g.insert(ptr);
    }
}

const uint8_t* sliceWrapping(const uint8_t* data, size_t length, uint64_t offset, uint64_t size) {
    // ruleid: cw-bounds-check-sum-overflow
    if (offset + size > length) {
        throw std::range_error("out of bounds");
    }
    return data + offset;
}

const uint8_t* sliceSafe(const uint8_t* data, size_t length, uint64_t offset, uint64_t size) {
    // ok: cw-bounds-check-sum-overflow
    if (offset > length || size > length - offset) {
        throw std::range_error("out of bounds");
    }
    return data + offset;
}

// A device-style buffer reached through a struct member: the shape a caller fills, where the
// contract "the caller validates" is what goes wrong. This is the Hercules write-exit defect.
struct Device {
    uint8_t* buf;
    size_t   bufoffhi;
};

void copyUnchecked(Device* dev, size_t off, const uint8_t* src, size_t len) {
    // ruleid: cw-unchecked-copy-into-member-buffer
    memcpy(dev->buf + off, src, len);
}

// A check in the enclosing function, so the copy is not this rule's business — even though the
// check itself is the wrapping form, which is the OTHER rule's business.
void copyChecked(Device* dev, size_t off, const uint8_t* src, size_t len) {
    // ruleid: cw-bounds-check-sum-overflow
    if (off + len > dev->bufoffhi) {
        throw std::range_error("out of bounds");
    }
    // ok: cw-unchecked-copy-into-member-buffer
    memcpy(dev->buf + off, src, len);
}
