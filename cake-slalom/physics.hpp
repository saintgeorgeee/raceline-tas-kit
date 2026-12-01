#pragma once
#include <algorithm>
#include <array>
#include <cstdint>
#include <cmath>
#include <fstream>
#include <stdexcept>
#include <string>
#include <vector>

constexpr double halfHull = 0.6875;
constexpr double epsilon = 1e-6;
constexpr double dt = 0.05;
constexpr double radians = 0.017453292519943295;

constexpr std::array<float, 10> contactMeans(float value) {
    std::array<float, 10> means{};
    means[0] = value;
    float sum = 0.f;
    for (int count = 1; count <= 9; ++count) {
        sum += value;
        means[count] = sum / float(count);
    }
    return means;
}

struct Point { double x, z; };
struct State {
    Point p;
    double yaw = 0, vx = 0, vz = 0, omega = 0;
};

struct Map {
    int x0, z0, width, depth;
    std::vector<std::string> ice, walls;

    explicit Map(const std::string& path) {
        std::ifstream file(path);
        read(file);
    }

    explicit Map(std::istream& file) { read(file); }

private:
    std::vector<int> wallTotals;
    std::vector<uint8_t> supportCodes;
    std::array<double, 220> supportDrag{};
    std::array<float, 220> uniformDrag{};
    std::array<int8_t, 220> uniformCount{};

    void buildSupportCache() {
        // The fixed hull overlaps two or three columns and rows. Only nine
        // footprint patterns are possible in each cell, including edge cells.
        constexpr std::array<int, 3> left{-1, -1, 0};
        constexpr std::array<int, 3> right{1, 2, 2};
        uint8_t codes[10][10][10]{};
        constexpr auto blueMean = contactMeans(.989f);
        constexpr auto packedMean = contactMeans(.98f);
        constexpr auto groundMean = contactMeans(.6f);
        int next = 0;
        for (int count = 0; count <= 9; ++count)
            for (int blue = 0; blue <= count; ++blue)
                for (int ground = 0; ground <= count - blue; ++ground) {
                    codes[count][blue][ground] = next;
                    if (count) {
                        supportDrag[next] =
                            (blue * .989 + (count - blue - ground) * .98 + ground * .6) / count;
                        if (blue == count || ground == count || (!blue && !ground)) {
                            uniformCount[next] = count;
                            uniformDrag[next] = blue ? blueMean[count] :
                                ground ? groundMean[count] : packedMean[count];
                        } else {
                            uniformCount[next] = -1;
                        }
                    }
                    ++next;
                }
        const size_t stride = size_t(width) + 2;
        supportCodes.assign(9 * stride * (size_t(depth) + 2), 0);
        for (int z = -1; z <= depth; ++z) for (int x = -1; x <= width; ++x) {
            char nearby[3][3];
            bool supported = false;
            for (int dz = -1; dz <= 1; ++dz) for (int dx = -1; dx <= 1; ++dx) {
                char tile = cell(ice, x0 + x + dx, z0 + z + dz);
                nearby[dz + 1][dx + 1] = tile;
                supported |= tile == 'B' || tile == 'I' || tile == 'G';
            }
            if (!supported) continue;
            size_t base = 9 * ((z + 1) * stride + x + 1);
            for (int rz = 0; rz < 3; ++rz) for (int rx = 0; rx < 3; ++rx) {
                int count = 0, blue = 0, ground = 0;
                for (int dz = left[rz]; dz < right[rz]; ++dz)
                    for (int dx = left[rx]; dx < right[rx]; ++dx) {
                        char tile = nearby[dz + 1][dx + 1];
                        count += tile == 'B' || tile == 'I' || tile == 'G';
                        blue += tile == 'B';
                        ground += tile == 'G';
                    }
                supportCodes[base + rz * 3 + rx] = codes[count][blue][ground];
            }
        }
    }

    bool hasWall(int left, int top, int right, int bottom) const {
        left = std::clamp(left - x0, 0, width);
        right = std::clamp(right - x0, 0, width);
        top = std::clamp(top - z0, 0, depth);
        bottom = std::clamp(bottom - z0, 0, depth);
        const size_t stride = size_t(width) + 1;
        return wallTotals[bottom * stride + right] - wallTotals[top * stride + right]
             - wallTotals[bottom * stride + left] + wallTotals[top * stride + left] > 0;
    }

    void read(std::istream& file) {
        if (!(file >> x0 >> z0 >> width >> depth) || width < 1 || depth < 1)
            throw std::runtime_error("Invalid map header");
        for (auto* layer : {&ice, &walls}) {
            layer->resize(depth);
            for (auto& row : *layer)
                if (!(file >> row) || int(row.size()) != width)
                    throw std::runtime_error("Invalid map row");
        }
        const size_t stride = size_t(width) + 1;
        wallTotals.assign(stride * (size_t(depth) + 1), 0);
        for (int z = 0; z < depth; ++z) {
            int row = 0;
            for (int x = 0; x < width; ++x) {
                row += walls[z][x] == '#';
                wallTotals[(z + 1) * stride + x + 1] = wallTotals[z * stride + x + 1] + row;
            }
        }
        buildSupportCache();
    }

public:
    char cell(const std::vector<std::string>& layer, int x, int z) const {
        x -= x0;
        z -= z0;
        return x >= 0 && x < width && z >= 0 && z < depth ? layer[z][x] : '.';
    }

private:
    uint8_t supportCode(Point p) const {
        int ix = std::floor(p.x), iz = std::floor(p.z);
        int x = ix - x0, z = iz - z0;
        if (x < -1 || x > width || z < -1 || z > depth) return 0;
        auto pattern = [](double position, int index) {
            if (std::floor(position - halfHull) == index) return 2;
            return std::ceil(position + halfHull) == index + 1 ? 0 : 1;
        };
        size_t base = 9 * ((z + 1) * (size_t(width) + 2) + x + 1);
        return supportCodes[base + 3 * pattern(p.z, iz) + pattern(p.x, ix)];
    }

public:
    double surface(Point p) const { return supportDrag[supportCode(p)]; }

    double minecraftSurface(Point p, int yaw, int& count) const {
        // Homogeneous footprints have the same float sum in every visit order.
        const auto code = supportCode(p);
        if (uniformCount[code] >= 0) {
            count = uniformCount[code];
            return uniformDrag[code];
        }
        const int left = std::floor(p.x-halfHull), right = std::ceil(p.x+halfHull)-1;
        const int top = std::floor(p.z-halfHull), bottom = std::ceil(p.z+halfHull)-1;
        const bool swapped = yaw == 90 || yaw == 270;
        const bool reverseOuter = yaw == 0 || yaw == 270;
        const bool reverseInner = yaw == 0 || yaw == 90;
        const int outerSize = swapped ? bottom-top+1 : right-left+1;
        const int innerSize = swapped ? right-left+1 : bottom-top+1;
        float total = 0;
        count = 0;
        // Java visits world X first, then world Z, and rounds each addition to float.
        for (int outer = 0; outer < outerSize; ++outer) {
            for (int inner = 0; inner < innerSize; ++inner) {
                const int a = reverseOuter ? outerSize-1-outer : outer;
                const int b = reverseInner ? innerSize-1-inner : inner;
                const char tile = cell(ice, left+(swapped ? b : a), top+(swapped ? a : b));
                if (tile != 'B' && tile != 'I' && tile != 'G') continue;
                total += tile == 'B' ? .989f : tile == 'I' ? .98f : .6f;
                ++count;
            }
        }
        return count ? total / float(count) : 0.;
    }

    bool overlaps(Point p) const {
        return hasWall(std::floor(p.x - halfHull), std::floor(p.z - halfHull),
                       std::ceil(p.x + halfHull), std::ceil(p.z + halfHull));
    }

    bool sweepClear(Point from, Point to) const {
        return !hasWall(std::floor(std::min(from.x, to.x)-halfHull),
                        std::floor(std::min(from.z, to.z)-halfHull),
                        std::ceil(std::max(from.x, to.x)+halfHull),
                        std::ceil(std::max(from.z, to.z)+halfHull));
    }

    bool move(Point& p, double displacement, bool xAxis, double margin = epsilon) const {
        if (displacement == 0) return false;
        double& position = xAxis ? p.x : p.z;
        double other = xAxis ? p.z : p.x;
        double end = position + displacement, goal = end;
        int low = std::floor(std::min(position, goal) - halfHull);
        int high = std::ceil(std::max(position, goal) + halfHull);
        const int otherLow = std::floor(other - halfHull), otherHigh = std::ceil(other + halfHull);
        if (!(xAxis ? hasWall(low, otherLow, high, otherHigh)
                    : hasWall(otherLow, low, otherHigh, high))) {
            position = goal;
            return false;
        }
        for (int a = low; a < high; ++a)
            for (int b = otherLow; b < otherHigh; ++b) {
                if (cell(walls, xAxis ? a : b, xAxis ? b : a) != '#') continue;
                if (displacement > 0 && position + halfHull <= a && end + halfHull > a)
                    end = std::max(position, a - halfHull - margin);
                if (displacement < 0 && position - halfHull >= a + 1 && end - halfHull < a + 1)
                    end = std::min(position, a + 1 + halfHull + margin);
            }
        position = end;
        return end != goal;
    }
};

struct Action { const char* keys; double thrust; int steer; };
constexpr Action actions[] = {
    {"W", .8, 0}, {"WA", .8, -1}, {"WD", .8, 1}, {"", 0, 0},
    {"A", .1, -1}, {"D", .1, 1}, {"S", -.1, 0}, {"SA", -.1, -1},
    {"SD", -.1, 1}, {"WS", .7, 0}, {"WSA", .7, -1}, {"WSD", .7, 1}
};

struct Motion { Point corner; int collisions; };

inline void minecraftThrust(State& state, float drag, Action action, int yawOffset, int contactCount = 0) {
    static const auto sine = [] {
        std::vector<float> table(65536);
        for (int i = 0; i < 65536; ++i)
            table[i] = float(std::sin(i * (2. * std::acos(-1.)) / 65536.));
        return table;
    }();
    const float omega = float(state.omega) * drag + float(action.steer);
    const float yaw = float(state.yaw + yawOffset) + omega;
    state.omega = omega;
    state.yaw = double(yaw) - yawOffset;
    const float heading = yaw * 0.017453292f;
    // Keep the exact float sums used by OpenBoatUtils.
    constexpr auto forwardMean = contactMeans(.04f);
    constexpr auto smallMean = contactMeans(.005f);
    const float forward = forwardMean[contactCount], small = smallMean[contactCount];
    const float thrust = action.thrust == .8 ? forward : action.thrust == .7 ? forward-small :
                         action.thrust == .1 ? small : action.thrust == -.1 ? -small : 0.f;
    const float nativeX = sine[int(-heading * 10430.378f) & 65535] * thrust;
    const float nativeZ = sine[int(heading * 10430.378f + 16384.f) & 65535] * thrust;
    const double localX[] = {-nativeX, -nativeZ, nativeX, nativeZ};
    const double localZ[] = {-nativeZ, nativeX, nativeZ, -nativeX};
    state.vx = drag * state.vx + localX[yawOffset / 90] * 20.;
    state.vz = drag * state.vz + localZ[yawOffset / 90] * 20.;
}

inline void applyThrust(State& state, double drag, Action action, int nativeYaw, int contactCount = 0) {
    if (nativeYaw >= 0) {
        minecraftThrust(state, float(drag), action, nativeYaw, contactCount);
    } else {
        state.omega = drag * state.omega + action.steer;
        state.yaw += state.omega;
        const double heading = state.yaw * radians;
        state.vx = drag * state.vx + std::sin(heading) * action.thrust;
        state.vz = drag * state.vz - std::cos(heading) * action.thrust;
    }
}

inline Point unobstructedPosition(const State& state) {
    const double dx = state.vx*dt, dz = state.vz*dt;
    return {dx != 0. ? state.p.x+dx : state.p.x, dz != 0. ? state.p.z+dz : state.p.z};
}

inline Motion moveBoat(State& state, const Map& map, int nativeYaw) {
    const bool xFirst = std::abs(state.vx) >= std::abs(state.vz);
    const Point end = unobstructedPosition(state);
    if (map.sweepClear(state.p, end)) {
        const Point corner = xFirst ? Point{end.x, state.p.z} : Point{state.p.x, end.z};
        state.p = end;
        return {corner, 0};
    }
    auto move = [&](bool xAxis) {
        double& velocity = xAxis ? state.vx : state.vz;
        if (!map.move(state.p, velocity * dt, xAxis, nativeYaw >= 0 ? 0. : epsilon)) return 0;
        velocity = 0;
        return 1;
    };
    int collisions = move(xFirst);
    Point corner = state.p;
    collisions += move(!xFirst);
    return {corner, collisions};
}

inline Motion step(State& state, const Map& map, double drag, Action action, int nativeYaw = -1, int contactCount = 0) {
    applyThrust(state, drag, action, nativeYaw, contactCount);
    return moveBoat(state, map, nativeYaw);
}
