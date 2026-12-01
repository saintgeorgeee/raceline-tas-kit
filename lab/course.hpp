#pragma once
#include "physics.hpp"
#include <array>
#include <limits>
#include <optional>
#include <queue>

struct Gate { Point p; double radius; };
struct Box {
    Point min, max;
    bool contains(Point p) const {
        return min.x <= p.x && p.x <= max.x && min.z <= p.z && p.z <= max.z;
    }
};

struct Line {
    double left, right, z;
    int direction;

    bool crosses(Point a, Point b, int sign, double padding = 0) const {
        if ((a.z - z) * sign >= 0 || (b.z - z) * sign < 0) return false;
        double x = a.x + (b.x - a.x) * (z - a.z) / (b.z - a.z);
        return left - padding <= x && x <= right + padding;
    }
};

inline std::istream& operator>>(std::istream& in, Line& line) {
    return in >> line.left >> line.right >> line.z >> line.direction;
}

struct Course {
    State spawn;
    Line start, finish;
    Point island;
    int lapWinding;
    std::vector<Gate> checkpoints;
    std::optional<Box> jumpGuide;
    int nativeYaw = -1;
    bool openBoatUtils = false;

    explicit Course(const std::string& path) {
        std::ifstream file(path);
        int count;
        if (!(file >> spawn.p.x >> spawn.p.z >> spawn.yaw >> spawn.vx >> spawn.vz
                   >> spawn.omega >> start >> finish
                   >> island.x >> island.z >> lapWinding >> count) || count < 0)
            throw std::runtime_error("Invalid course");
        for (auto line : {start, finish})
            if (line.left >= line.right || std::abs(line.direction) != 1)
                throw std::runtime_error("Invalid timing line");
        checkpoints.resize(count);
        for (auto& gate : checkpoints)
            if (!(file >> gate.p.x >> gate.p.z >> gate.radius) || gate.radius <= 0)
                throw std::runtime_error("Invalid checkpoint");
        std::vector<double> extra;
        for (double value; file >> value;) extra.push_back(value);
        if (!file.eof() || (extra.size() != 0 && extra.size() != 1 && extra.size() != 2 && extra.size() != 4 && extra.size() != 5 && extra.size() != 6))
            throw std::runtime_error("Invalid course options");
        if (extra.size() >= 4) {
            Box box{{extra[0], extra[1]}, {extra[2], extra[3]}};
            if (box.min.x > box.max.x || box.min.z > box.max.z)
                throw std::runtime_error("Invalid jump guidance box");
            jumpGuide = box;
        }
        const size_t physicsOptions = extra.size() % 4;
        if (physicsOptions) {
            const bool custom = physicsOptions == 2;
            if (custom && extra.back() != 1.)
                throw std::runtime_error("Invalid Minecraft physics profile");
            openBoatUtils = custom;
            const double angle = extra[extra.size() - physicsOptions];
            if (angle != 0 && angle != 90 && angle != 180 && angle != 270)
                throw std::runtime_error("Invalid Minecraft yaw offset");
            nativeYaw = int(angle);
        }
    }

    bool sameLine() const {
        return start.z == finish.z && start.left == finish.left &&
               start.right == finish.right && start.direction == finish.direction;
    }

    int winding(Point a, Point b) const {
        // Call on actual axis-separated motion. The ray extends east from the island.
        if (a.x != b.x || a.x <= island.x) return 0;
        return int(a.z < island.z && b.z >= island.z)
             - int(b.z < island.z && a.z >= island.z);
    }
};

struct Run {
    State state;
    int tick = 0, start = 0, winding = 0, checkpoint = 0, collisions = 0;
    bool finished = false;
    double startPhase = 0, finishPhase = 0;

    double elapsedTicks() const {
        if (!start) return 0;
        return tick - start + (finished ? finishPhase : 1.) - startPhase;
    }
};

inline bool recordMotion(Run& run, Point previous, Motion motion, const Map& map, const Course& course) {
    if (!map.surface(run.state.p)) return false;
    ++run.tick;
    run.collisions += motion.collisions;

    for (Point next : {motion.corner, run.state.p}) {
        const double segmentStart = previous.z;
        if (!run.start && course.start.crosses(previous, next, course.start.direction)) {
            run.start = run.tick;
            run.startPhase = (course.start.z - segmentStart) / (next.z - segmentStart);
            previous.z = course.start.z;  // Actual motion along Z has a fixed X.
        }
        if (run.start) {
            if (course.finish.crosses(previous, next, course.finish.direction)) {
                Point finish{next.x, course.finish.z};
                run.winding += course.winding(previous, finish);
                if ((!course.lapWinding || run.winding == course.lapWinding) &&
                    run.checkpoint == int(course.checkpoints.size())) {
                    run.finished = true;
                    run.finishPhase = (finish.z - segmentStart) / (next.z - segmentStart);
                    break;
                }
                previous = finish;
            }
            run.winding += course.winding(previous, next);
        }
        previous = next;
    }
    if (run.start && !run.finished && run.checkpoint < int(course.checkpoints.size())) {
        auto gate = course.checkpoints[run.checkpoint];
        if (std::hypot(run.state.p.x - gate.p.x, run.state.p.z - gate.p.z) <= gate.radius)
            ++run.checkpoint;
    }
    return true;
}

inline double drivingSurface(const Map& map, const Course& course, Point position, int& count) {
    return course.openBoatUtils ? map.minecraftSurface(position, course.nativeYaw, count) :
                                 map.surface(position);
}

inline bool advance(Run& run, int action, const Map& map, const Course& course) {
    int count = 0;
    const double drag = drivingSurface(map, course, run.state.p, count);
    if (!drag) return false;
    const Point previous = run.state.p;
    const Motion motion = step(run.state, map, drag, actions[action], course.nativeYaw, count);
    return recordMotion(run, previous, motion, map, course);
}

class Guide {
    struct Edge { int node; float cost; };
    const Map& map;
    const Course& course;
    std::vector<std::vector<Edge>> graph;
    std::vector<std::vector<float>> fields;
    double clearanceWeight;
    bool interpolation;
    double momentumWeight, gainLimit;
    static constexpr float missing = std::numeric_limits<float>::infinity();

    Point position(int index) const {
        return {map.x0 + index % map.width + .5, map.z0 + index / map.width + .5};
    }

    std::vector<float> distances(int target) const {
        std::vector<float> distance(graph.size(), missing);
        using Entry = std::pair<float, int>;
        std::priority_queue<Entry, std::vector<Entry>, std::greater<Entry>> queue;
        for (int i = 0; i < int(graph.size()); ++i) {
            if (graph[i].empty()) continue;
            Point p = position(i);
            bool source;
            if (target < int(course.checkpoints.size())) {
                auto gate = course.checkpoints[target];
                source = std::hypot(p.x - gate.p.x, p.z - gate.p.z) <= gate.radius;
            } else {
                auto line = target == int(course.checkpoints.size()) ? course.finish : course.start;
                double before = (line.z - p.z) * line.direction;
                source = before > 0 && before <= 1 && line.left <= p.x && p.x <= line.right;
            }
            if (source) {
                distance[i] = 0;
                queue.emplace(0, i);
            }
        }
        while (!queue.empty()) {
            auto [cost, i] = queue.top();
            queue.pop();
            if (cost != distance[i]) continue;
            for (auto edge : graph[i]) {
                float candidate = cost + edge.cost;
                if (candidate >= distance[edge.node]) continue;
                distance[edge.node] = candidate;
                queue.emplace(candidate, edge.node);
            }
        }
        return distance;
    }

public:
    Guide(const Map& map, const Course& course, double weight, bool blend, double iceBias = 0, double momentum = .035, double projectionLimit = 0)
        : map(map), course(course), graph(map.width * map.depth), clearanceWeight(weight), interpolation(blend), momentumWeight(momentum), gainLimit(projectionLimit) {
        std::vector<bool> valid(graph.size());
        std::vector<float> iceCost(graph.size());
        std::vector<uint8_t> clearance(graph.size(), 25);
        for (int i = 0; i < int(graph.size()); ++i) {
            Point p = position(i);
            valid[i] = map.cell(map.ice, std::floor(p.x), std::floor(p.z)) != '.' && !map.overlaps(p);
            if (valid[i] && clearanceWeight) {
                const int x = int(std::floor(p.x)), z = int(std::floor(p.z));
                int count = 0;
                for (int dz = -2; dz <= 2; ++dz)
                    for (int dx = -2; dx <= 2; ++dx)
                        count += map.cell(map.ice, x+dx, z+dz) != '.';
                clearance[i] = uint8_t(count);
            }
            if (valid[i] && iceBias) {
                const double surface = map.surface(p);
                iceCost[i] = iceBias * std::max(0., (.989 - surface) / .389);
            }
        }
        for (int i = 0; i < int(graph.size()); ++i) {
            if (!valid[i]) continue;
            Point p = position(i);
            int x = i % map.width, z = i / map.width;
            for (int dz = 0; dz <= 3; ++dz)
                for (int dx = dz ? -3 : 1; dx <= 3; ++dx) {
                    double length = std::hypot(dx, dz);
                    if (length > 3.65 || x + dx < 0 || x + dx >= map.width ||
                        z + dz >= map.depth) continue;
                    int j = i + dz * map.width + dx;
                    if (!valid[j]) continue;
                    Point q = position(j);
                    bool jump = course.jumpGuide && course.jumpGuide->contains(p) &&
                                course.jumpGuide->contains(q);
                    if (!jump && length > 1.5) continue;
                    if (course.sameLine() &&
                        (course.start.crosses(p, q, 1, 1) || course.start.crosses(p, q, -1, 1))) continue;
                    if (!map.sweepClear(p, q)) {
                        Point corner = p;
                        if (map.move(corner, dx, true) || map.move(corner, dz, false)) continue;
                        corner = p;
                        if (map.move(corner, dz, false) || map.move(corner, dx, true)) continue;
                    }
                    if (!jump && dx && dz && (!valid[i + dx] || !valid[i + dz * map.width])) continue;
                    float cost = jump ? length * .75 : length * (1 + (50 - clearance[i] - clearance[j]) * clearanceWeight);
                    cost *= 1 + .5f * (iceCost[i] + iceCost[j]);
                    graph[i].push_back({j, cost});
                    graph[j].push_back({i, cost});
                }
        }
        for (int target = 0; target <= int(course.checkpoints.size()) + !course.sameLine(); ++target)
            fields.push_back(distances(target));
    }

    double distance(Point p, int target) const {
        int x = std::floor(p.x) - map.x0, z = std::floor(p.z) - map.z0;
        const auto& field = fields[target];
        if (interpolation && (!course.sameLine() || std::abs(p.z - course.start.z) > 2)) {
            int x0 = int(std::floor(p.x - .5)) - map.x0;
            int z0 = int(std::floor(p.z - .5)) - map.z0;
            double fx = p.x - (map.x0 + x0 + .5);
            double fz = p.z - (map.z0 + z0 + .5);
            double weighted = 0, weightSum = 0;
            for (int dz = 0; dz < 2; ++dz) for (int dx = 0; dx < 2; ++dx) {
                int xx = x0 + dx, zz = z0 + dz;
                if (xx < 0 || xx >= map.width || zz < 0 || zz >= map.depth) continue;
                float value = field[zz * map.width + xx];
                if (!std::isfinite(value)) continue;
                double weight = (dx ? fx : 1 - fx) * (dz ? fz : 1 - fz);
                weighted += weight * value;
                weightSum += weight;
            }
            if (weightSum > 0) return weighted / weightSum;
        }
        double best = missing, nearest = missing, weightSum = 0, weighted = 0;
        for (int dz = -1; dz <= 1; ++dz)
            for (int dx = -1; dx <= 1; ++dx) {
                int xx = x + dx, zz = z + dz;
                if (xx < 0 || xx >= map.width || zz < 0 || zz >= map.depth) continue;
                int i = zz * map.width + xx;
                if (!std::isfinite(field[i])) continue;
                Point q = position(i);
                // Stay on the correct side of the timing line near the start/finish.
                const auto& line = course.start;
                if (course.sameLine() &&
                    (line.crosses(p, q, 1, 1) || line.crosses(p, q, -1, 1) ||
                    (p.z == line.z && p.x >= line.left && p.x <= line.right &&
                     (q.z - p.z) * line.direction < 0))) continue;
                double d = std::hypot(q.x - p.x, q.z - p.z);
                if (interpolation) {
                    double w = std::max(0., 1 - std::abs(p.x - q.x))
                             * std::max(0., 1 - std::abs(p.z - q.z));
                    weightSum += w;
                    weighted += w * field[i];
                }
                if (d < nearest - 1e-9) {
                    nearest = d;
                    best = field[i] + d;
                } else if (d <= nearest + 1e-9) best = std::min(best, field[i] + d);
            }
        if (weightSum > 0) return weighted / weightSum;
        return std::isfinite(best) ? best : 1e4;
    }

    int target(const Run& run) const {
        return run.start ? run.checkpoint : int(course.checkpoints.size()) + !course.sameLine();
    }

    double stalledContact(const Run& before, const Run& after, int ticks) const {
        const int gate = target(before);
        if (gate != target(after)) return 0;
        const double progress = distance(before.state.p, gate) - distance(after.state.p, gate);
        const double speed = std::hypot(after.state.vx, after.state.vz);
        // At a corner the useful component can survive contact. Only accumulate
        // a cost when both the progress and the remaining motion are low.
        const double slow = std::clamp(1 - speed / 16., 0., 1.);
        const double stalled = std::clamp(1 - progress / (.25 * ticks), 0., 1.5);
        return std::min(after.collisions - before.collisions, ticks) * slow * stalled;
    }

    double score(const Run& run, double lookahead, double* distant = nullptr) const {
        int target = this->target(run);
        const auto& s = run.state;
        double d = distance(s.p, target);
        const double limit = gainLimit > 0 ? gainLimit : interpolation ? 16. : 8.;
        const double speed = std::hypot(s.vx, s.vz);
        auto forecast = [&](double seconds, double weight) {
            Point projected = s.p;
            map.move(projected, s.vx * seconds, true);
            map.move(projected, s.vz * seconds, false);
            const double gain = std::clamp(d - distance(projected, target), -limit, limit);
            return d - weight * gain - momentumWeight * speed;
        };
        if (distant) *distant = forecast(lookahead * 2, 1.35);
        return forecast(lookahead, .7);
    }
};
