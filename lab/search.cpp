#include <sstream>
#include "course.hpp"
#include <iomanip>
#include <cstdlib>
#include <chrono>
#include <filesystem>
#include <iostream>
#include <random>
#include <unordered_set>
#include <tuple>
#ifdef _WIN32
#include <thread>
#endif

struct Result {
    Run run;
    std::vector<int> keys;
};

auto timeKey(const Run& run) {
    return std::tuple(run.elapsedTicks(), run.tick, run.collisions);
}

// Atomic publication keeps the last replay readable even if the process stops.
void publishInputs(const std::vector<int>& keys, const std::string& path) {
    if (path.empty()) return;
    std::string temporary = path + ".tmp";
    std::ofstream out(temporary);
    for (int action : keys) out << action << '\n';
    out.close();
    if (!out) throw std::runtime_error("Cannot write search checkpoint");
#ifdef _WIN32
    // A concurrent Windows reader can briefly block replacement of the checkpoint.
    for (int attempt = 0; attempt < 20; ++attempt) {
        std::error_code error;
        std::filesystem::rename(temporary, path, error);
        if (!error) return;
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
#endif
    std::filesystem::rename(temporary, path);
}

class Probe {
    std::string path;
    std::chrono::steady_clock::time_point last{};
public:
    explicit Probe(const char* file) : path(file ? file : "") {}
    bool ready() const {
        return !path.empty() && std::chrono::steady_clock::now() - last >=
               std::chrono::milliseconds(600);
    }
    void publish(const std::vector<int>& keys) {
        if (keys.empty()) return;
        publishInputs(keys, path);
        last = std::chrono::steady_clock::now();
    }
};

struct StateBinHash {
    size_t operator()(const std::array<int, 9>& values) const {
        size_t hash = 0;
        for (int value : values) hash ^= size_t(value) + 0x9e3779b9 + (hash << 6) + (hash >> 2);
        return hash;
    }
};

struct Node {
    Run run;
    size_t path;
    double score;
    double stall = 0;
};
struct Link {
    size_t parent;
    int action, count;
};

Result beamSearch(const Map& map, const Course& course, const Guide& guide,
                  int width, int chunk, int horizon, double lookahead, std::mt19937& rng,
                  const Result& incumbent, const Result& checkpointFloor, const std::string& checkpointPath,
                  bool unpruned, Probe& probe, int prefixTicks, double variation, bool diverse, bool exits, bool assessWalls) {
    const bool clean = std::getenv("RACE_CLEAN") != nullptr;
    const bool mixedInputs = std::getenv("RACE_FRESH_MIX") != nullptr;
    std::vector<Link> paths(1);
    Run start{course.spawn};
    if (prefixTicks < 0 || prefixTicks >= horizon || prefixTicks > int(incumbent.keys.size()))
        throw std::runtime_error("Invalid retained prefix");
    for (int i = 0; i < prefixTicks; ++i) {
        if (!advance(start, incumbent.keys[i], map, course) || start.finished)
            throw std::runtime_error("Invalid replay prefix");
    }
    Node bestPartial{start, 0, guide.score(start, lookahead)};
    std::vector<Node> beam{bestPartial};
    const bool keepSeed = !unpruned || (clean && incumbent.run.finished && !incumbent.run.collisions);
    Result best = keepSeed ? incumbent : Result{};
    auto recover = [&](size_t path) {
        std::vector<int> keys;
        for (; path; path = paths[path].parent) {
            auto link = paths[path];
            keys.insert(keys.end(), link.count, link.action);
        }
        std::reverse(keys.begin(), keys.end());
        keys.insert(keys.begin(), incumbent.keys.begin(), incumbent.keys.begin() + prefixTicks);
        return keys;
    };

    struct Candidate {
        Node node;
        int action, count;
        int second = -1, split = 0;
        double score, distant;
    };
    for (int tick = prefixTicks; tick < horizon && !beam.empty(); tick += chunk) {
        std::vector<Candidate> candidates;
        const int length = std::min(chunk, horizon - tick);
        const double forecast = std::max(.05, lookahead + variation * std::sin(tick * .016));
        const double progressBias = variation * std::sin(tick * .009 + 2);
        const int split = mixedInputs ? length/2 : 0;
        candidates.reserve(beam.size() * (std::size(actions) + (split ? 6 : 0)));
        for (const auto& parent : beam) {
            std::array<Run, 3> prefixes;
            std::array<bool, 3> usable{};
            auto extend = [&](Run run, int action, int count, int second) {
                const int input = second < 0 ? action : second;
                for (; count < length;) {
                    if (!advance(run, input, map, course) || (clean && run.collisions)) break;
                    ++count;
                    if (run.finished) {
                        if (!best.run.finished || timeKey(run) < timeKey(best.run)) {
                            best = {run, recover(parent.path)};
                            const int firstCount = second < 0 ? count : split;
                            best.keys.insert(best.keys.end(), firstCount, action);
                            best.keys.insert(best.keys.end(), count-firstCount, input);
                            if (const char* route = std::getenv("RACE_ROUTE"); route && !run.collisions)
                                publishInputs(best.keys, route);
                            if (!checkpointFloor.run.finished || timeKey(best.run) < timeKey(checkpointFloor.run))
                                publishInputs(best.keys, checkpointPath);
                            std::cerr << "Giro esplorato " << run.tick - run.start
                                      << " tick, partenza " << run.start << '\n';
                        }
                        break;
                    }
                    if (count == split && second < 0 && action < int(prefixes.size())) {
                        prefixes[action] = run;
                        usable[action] = true;
                    }
                    if (count == length &&
                        !(best.run.finished && run.start &&
                          run.elapsedTicks() >= best.run.elapsedTicks())) {
                        double distant = 0;
                        double score = guide.score(run, forecast, diverse ? &distant : nullptr) -
                            progressBias * std::hypot(run.state.vx, run.state.vz);
                        double stall = parent.stall * .65;
                        if (assessWalls && run.collisions > parent.run.collisions)
                            stall += guide.stalledContact(parent.run, run, count);
                        const double penalty = std::min(stall, 8.) * .7;
                        double jitter = (rng() % 1000) * .00001;
                        candidates.push_back({{run, parent.path, score + penalty, stall}, action, count,
                                              second, second < 0 ? 0 : split,
                                              score + penalty + jitter, distant + penalty + jitter});
                    }
                }
            };
            for (int action = 0; action < int(std::size(actions)); ++action)
                extend(parent.run, action, 0, -1);
            // Reuse exact half-block states to try turning on or off mid-block.
            if (split) {
                for (int first = 0; first < int(prefixes.size()); ++first) {
                    if (!usable[first]) continue;
                    for (int second = 0; second < int(prefixes.size()); ++second)
                        if (first != second) extend(prefixes[first], first, split, second);
                }
            }
        }
        beam.clear();
        std::unordered_set<std::array<int, 9>, StateBinHash> visited;
        visited.reserve(width);
        auto stateBin = [](const Node& n) {
            const auto& s = n.run.state;
            return std::array<int, 9>{
                int(bool(n.run.start)), n.run.checkpoint, n.run.winding,
                int(std::floor(s.p.x / .9)), int(std::floor(s.p.z / .9)),
                int(std::floor(std::remainder(s.yaw, 360.) / 12)),
                int(std::floor(s.vx / 2.5)), int(std::floor(s.vz / 2.5)),
                int(std::floor(s.omega / 2))
            };
        };
        auto retain = [&](const Candidate& candidate) {
            Node n = candidate.node;
            if (!visited.insert(stateBin(n)).second) return false;
            if (candidate.second < 0) {
                paths.push_back({n.path, candidate.action, candidate.count});
            } else {
                paths.push_back({n.path, candidate.action, candidate.split});
                paths.push_back({paths.size()-1, candidate.second, candidate.count-candidate.split});
            }
            n.path = paths.size() - 1;
            beam.push_back(n);
            auto progress = [](const Node& a) {
                return std::tuple(bool(a.run.start), a.run.checkpoint, -a.score);
            };
            if (progress(n) > progress(bestPartial)) bestPartial = n;
            return true;
        };
        auto rankThrough = [&](double Candidate::*score, size_t index, size_t& ranked) {
            if (index < ranked) return;
            auto order = [score](const Candidate& a, const Candidate& b) {
                auto key = [score](const Candidate& c) {
                    return std::tuple(!c.node.run.start, -c.node.run.checkpoint, c.*score,
                                      c.node.path, c.action, c.second);
                };
                return key(a) < key(b);
            };
            auto from = candidates.begin()+ranked;
            ranked = std::min(candidates.size(), index+size_t(width));
            auto to = candidates.begin()+ranked;
            if (to != candidates.end()) std::nth_element(from, to, candidates.end(), order);
            std::sort(from, to, order);
        };
        auto select = [&](double Candidate::*score, int limit, size_t& ranked) {
            for (size_t i = 0; i < candidates.size() && int(beam.size()) < limit; ++i) {
                rankThrough(score, i, ranked);
                retain(candidates[i]);
            }
        };
        const int exitSlots = exits ? width / 5 : 0;
        const int distantSlots = diverse ? width / 4 : 0;
        size_t ranked = 0;
        select(&Candidate::score, width - distantSlots - exitSlots, ranked);
        if (exitSlots) {
            // Keep a shortlist across broad motion states, then try driving each exit.
            std::unordered_set<std::array<int, 9>, StateBinHash> families;
            struct Exit { const Candidate* candidate; double score; };
            std::vector<Exit> shortlist;
            const int steps = std::clamp(2 * length, 6, 16);
            for (size_t i = 0; i < candidates.size(); ++i) {
                rankThrough(&Candidate::score, i, ranked);
                const auto& candidate = candidates[i];
                if (visited.count(stateBin(candidate.node))) continue;
                const auto& run = candidate.node.run;
                const auto& s = run.state;
                std::array<int, 9> family{
                    int(bool(run.start)), run.checkpoint, run.winding,
                    int(std::floor(s.p.x / 2.5)), int(std::floor(s.p.z / 2.5)),
                    int(std::floor(std::remainder(s.yaw, 360.) / 24)),
                    int(std::floor(s.vx / 5)), int(std::floor(s.vz / 5)),
                    int(std::floor(s.omega / 4))
                };
                if (!families.insert(family).second) continue;
                double continuation = std::numeric_limits<double>::infinity();
                for (int action : {0, 1, 2, 3, 6}) {
                    if (!assessWalls && action >= 3) break;
                    Run future = run;
                    int advanced = 0;
                    for (; advanced < steps && !future.finished; ++advanced)
                        if (!advance(future, action, map, course) ||
                            (mixedInputs && clean && future.collisions)) break;
                    if (mixedInputs && clean && future.collisions) continue;
                    if (future.finished)
                        continuation = std::min(continuation, -1e6 + future.elapsedTicks());
                    else if (advanced == steps)
                        continuation = std::min(continuation, guide.score(future, forecast) +
                            (assessWalls && future.collisions > run.collisions ?
                                guide.stalledContact(run, future, advanced) : 0.));
                }
                if (std::isfinite(continuation))
                    shortlist.push_back({&candidate, continuation});
                if (int(families.size()) == 3 * exitSlots) break;
            }
            std::stable_sort(shortlist.begin(), shortlist.end(), [](const Exit& a, const Exit& b) {
                const auto& x = a.candidate->node.run;
                const auto& y = b.candidate->node.run;
                return std::tuple(!x.start, -x.checkpoint, a.score) <
                       std::tuple(!y.start, -y.checkpoint, b.score);
            });
            int retained = 0;
            for (const auto& exit : shortlist) {
                if (retained == exitSlots) break;
                retained += retain(*exit.candidate);
            }
        }
        if ((diverse || exitSlots) && int(beam.size()) < width) {
            if (diverse) ranked = 0;
            select(diverse ? &Candidate::distant : &Candidate::score, width, ranked);
        }
        if (!beam.empty() && probe.ready()) probe.publish(recover(beam.front().path));
        if (tick % (chunk * 15) == 0 && !beam.empty()) {
            const auto& n = beam.front();
            std::cerr << "tick " << n.run.tick << " guida " << std::round(n.score)
                      << " avvolgimento " << n.run.winding << '\n';
        }
    }
    if (!best.run.finished) best = {bestPartial.run, recover(bestPartial.path)};
    return best;
}

void replaySuffix(const Map& map, const Course& course, const std::vector<int>& keys,
                  size_t from, Run run, std::vector<Run>& tail, bool clean = false) {
    for (size_t i = from; i < keys.size() && !run.finished; ++i) {
        const int action = keys[i];
        if (action < 0 || action >= int(std::size(actions)) || !advance(run, action, map, course))
            break;
        tail.push_back(run);
        if (clean && run.collisions) break;
    }
}

std::vector<Run> replay(const Map& map, const Course& course, const std::vector<int>& keys) {
    std::vector<Run> states{{course.spawn}};
    states.reserve(keys.size()+1);
    replaySuffix(map, course, keys, 0, states.front(), states);
    return states;
}

// Keep separate braking events so repeated restarts can try different entries.
int brakingPrefix(const std::vector<Run>& states, int horizon, int event) {
    std::vector<std::pair<double, int>> losses;
    for (int tick = 24; tick < int(states.size()); ++tick) {
        const auto& early = states[tick - 24];
        if (!early.start) continue;
        const auto& later = states[tick].state;
        double loss = std::hypot(early.state.vx, early.state.vz) - std::hypot(later.vx, later.vz);
        int start = std::max(0, tick - 85);
        if (start < horizon && loss > 0) losses.emplace_back(loss, start);
    }
    std::stable_sort(losses.begin(), losses.end(), [](auto a, auto b) { return a.first > b.first; });
    std::vector<int> entries;
    for (const auto& loss : losses) {
        const int start = loss.second;
        if (std::any_of(entries.begin(), entries.end(), [start](int previous) {
            return std::abs(start - previous) < 85;
        })) continue;
        entries.push_back(start);
        if (int(entries.size()) == event) break;
    }
    return entries.empty() ? 0 : entries[(event - 1) % entries.size()];
}

bool shiftSteeringPulse(std::vector<int>& keys, size_t& from, std::mt19937& rng) {
    const size_t stop = std::min(keys.size(), from+18);
    size_t begin = std::max<size_t>(1, from);
    while (begin < stop && actions[keys[begin-1]].steer == actions[keys[begin]].steer) ++begin;
    if (begin >= stop) return false;
    const int outer = keys[begin-1], pulse = keys[begin];
    size_t end = begin+1;
    while (end < keys.size() && end-begin < 24 && keys[end] == pulse) ++end;
    if (end == keys.size() || keys[end] != outer) return false;
    const size_t shift = 1+rng()%4;
    size_t next;
    if (rng()%2) {
        if (end+shift > keys.size() ||
            !std::all_of(keys.begin()+end, keys.begin()+end+shift, [outer](int key) {return key == outer;}))
            return false;
        next = begin+shift;
    } else {
        if (begin < shift ||
            !std::all_of(keys.begin()+begin-shift, keys.begin()+begin, [outer](int key) {return key == outer;}))
            return false;
        next = begin-shift;
    }
    std::fill(keys.begin()+begin, keys.begin()+end, outer);
    std::fill(keys.begin()+next, keys.begin()+next+end-begin, pulse);
    from = std::min(begin, next);
    return true;
}

Result improve(const Map& map, const Course& course, Result best, int trials, std::mt19937& rng, const std::string& checkpointPath, Probe& probe, const Result& incumbent) {
    if (!best.run.finished) return best;
    auto states = replay(map, course, best.keys);
    Result current = best;
    std::vector<int> keys;
    std::vector<Run> tail;
    tail.reserve(best.keys.size()+20);
    const bool extended = !checkpointPath.empty();
    const bool pulses = std::getenv("RACE_SHIFT_STEERING") != nullptr;
    const bool clean = std::getenv("RACE_CLEAN") != nullptr;
    for (int i = 0; i < trials; ++i) {
        if (extended && i % 20000 == 0)
            std::cerr << "Affinamento " << i << "/" << trials << " · "
                      << best.run.tick - best.run.start << " tick\n";
        if (i && i % 25000 == 0) {
            current = best;
            states = replay(map, course, current.keys);
        }
        keys = current.keys;
        size_t from = rng() % keys.size();
        size_t count = std::min<size_t>(keys.size() - from, 1 + rng() % (i % 5 ? 5 : 18));
        int action = rng() % std::size(actions);
        auto first = keys.begin() + from;
        switch (rng() % (pulses ? 14 : extended ? 8 : 5)) {
            case 0: keys.erase(first, first + count); break;
            case 1: keys.insert(first, count, action); break;
            case 2:
            case 3: std::fill(first, first + count, action); break;
            case 4:
                if (from + count < keys.size()) std::rotate(first, first + 1, first + count + 1);
                break;
            case 5: {
                size_t next = std::min(keys.size() - 1, from + 1 + rng() % 65);
                std::swap(keys[from], keys[next]);
                break;
            }
            case 6:
            case 7: {
                size_t next = std::min(keys.size() - 1, from + 1 + rng() % 120);
                keys[from] = rng() % 3;
                keys[next] = rng() % 3;
                break;
            }
            default:
                if (!shiftSteeringPulse(keys, from, rng)) keys[from] = action;
                break;
        }
        if (extended) keys.insert(keys.end(), 4, 0);
        tail.clear();
        replaySuffix(map, course, keys, from, states[from], tail, clean);
        const Run run = tail.empty() ? states[from] : tail.back();
        // Report a real tested prefix, even when the rest of the input was rejected.
        if (tail.size() > 2 && probe.ready()) {
            std::vector<int> prefix(keys.begin(), keys.begin() + run.tick);
            probe.publish(prefix);
        }
        if (!run.finished || (clean && run.collisions)) continue;
        if (timeKey(run) > timeKey(current.run)) {
            if (!extended || run.elapsedTicks() > best.run.elapsedTicks() + 3) continue;
            double loss = run.elapsedTicks() - current.run.elapsedTicks();
            double temperature = 1.3 - 1.1 * (i % 25000) / 25000.;
            double chance = loss > 0 ? .32 * std::exp(-loss / temperature) : .12;
            if (std::generate_canonical<double, 32>(rng) >= chance) continue;
        }
        keys.resize(run.tick);
        current.run = run;
        current.keys.swap(keys);
        states.resize(from+1);
        states.insert(states.end(), tail.begin(), tail.end());
        if (timeKey(run) < timeKey(best.run)) {
            if (run.elapsedTicks() < best.run.elapsedTicks())
                std::cerr << "Migliorato a " << std::fixed << std::setprecision(3)
                          << run.elapsedTicks() * dt << " s al tentativo " << i + 1 << '\n';
            best = current;
            if (const char* route = std::getenv("RACE_ROUTE"); route && !best.run.collisions)
                publishInputs(best.keys, route);
            if (!incumbent.run.finished || timeKey(best.run) <= timeKey(incumbent.run))
                publishInputs(best.keys, checkpointPath);
        }
    }
    return best;
}

Result load(const Map& map, const Course& course, const std::string& path) {
    std::ifstream file(path);
    if (!file) throw std::runtime_error("Cannot read input replay");
    std::vector<int> keys;
    for (int action; file >> action;) keys.push_back(action);
    if (!file.eof()) throw std::runtime_error("Invalid input replay");
    auto states = replay(map, course, keys);
    if (!states.back().finished || states.size() != keys.size() + 1)
        throw std::runtime_error("Input replay is not a complete valid lap");
    return {states.back(), std::move(keys)};
}

Result joinReplays(const Map& map, const Course& course, const Result& front, const Result& back,
                   const std::string& checkpoint) {
    const auto entries = replay(map, course, front.keys);
    const auto exits = replay(map, course, back.keys);
    const bool clean = std::getenv("RACE_CLEAN") != nullptr;
    struct Join { double score; int entry, exit; };
    std::vector<Join> joins;
    const int lastEntry = int(entries.size())-2, lastExit = int(exits.size())-2;
    for (int entry = front.run.start+2; entry <= lastEntry; entry += 2) {
        const auto& a = entries[entry];
        const int nominal = entry-front.run.start+back.run.start;
        for (int exit = std::max(back.run.start+2, nominal-24); exit <= std::min(lastExit, nominal+24); ++exit) {
            const auto& b = exits[exit];
            if (a.checkpoint != b.checkpoint || a.winding != b.winding) continue;
            const double estimate = a.elapsedTicks() + back.run.elapsedTicks() - b.elapsedTicks();
            if (estimate > front.run.elapsedTicks()+1.5) continue;
            const double dx = a.state.p.x-b.state.p.x, dz = a.state.p.z-b.state.p.z;
            const double pos = dx*dx+dz*dz;
            if (pos > 4.) continue;
            const double vx = a.state.vx-b.state.vx, vz = a.state.vz-b.state.vz;
            const double yaw = std::remainder(a.state.yaw-b.state.yaw, 360.);
            const double omega = a.state.omega-b.state.omega;
            const double mismatch = pos + .12*(vx*vx+vz*vz) + .012*yaw*yaw + .09*omega*omega;
            joins.push_back({mismatch + .7*(estimate-front.run.elapsedTicks()), entry, exit});
        }
    }
    std::sort(joins.begin(), joins.end(), [](const Join& a, const Join& b) {
        return std::tie(a.score,a.entry,a.exit) < std::tie(b.score,b.entry,b.exit);
    });
    Result best = front;
    std::vector<int> tested((entries.size()+15)/16, 0);
    int count = 0;
    for (const auto& join : joins) {
        if (tested[join.entry/16]++ >= 3) continue;
        if (++count > 180) break;
        for (const int shift : {0, -1, 1}) {
            Run run = entries[join.entry];
            const int held = front.keys[join.entry-1];
            if (shift < 0 && (!advance(run,held,map,course) || run.finished || (clean && run.collisions)))
                continue;
            const int begin = join.exit+std::max(0,shift);
            int end = begin;
            for (; end < int(back.keys.size()) && !run.finished; ++end) {
                if (!advance(run,back.keys[end],map,course) || (clean && run.collisions) ||
                    (!run.finished && run.elapsedTicks() >= best.run.elapsedTicks())) break;
            }
            int extra = 0;
            if (end == int(back.keys.size())) {
                while (!run.finished && extra < 4 && advance(run,0,map,course)) ++extra;
            }
            if (!run.finished || (clean && run.collisions) || timeKey(run) >= timeKey(best.run)) continue;
            best = {run, {front.keys.begin(), front.keys.begin()+join.entry}};
            if (shift < 0) best.keys.push_back(held);
            best.keys.insert(best.keys.end(), back.keys.begin()+begin, back.keys.begin()+end);
            best.keys.insert(best.keys.end(), extra, 0);
            publishInputs(best.keys, checkpoint);
        }
    }
    return best;
}

void save(const Map& map, const Course& course, const Result& result, const std::string& path) {
    auto states = replay(map, course, result.keys);
    const auto& last = states.back();
    if (states.size() != result.keys.size() + 1 || last.finished != result.run.finished ||
        timeKey(last) != timeKey(result.run))
        throw std::runtime_error("Replay diverged");
    std::ofstream csv(path + ".csv"), input(path + ".tas");
    if (!csv || !input) throw std::runtime_error("Cannot write replay");
    csv << "tick,input,x,z,vx,vz,yaw,omega,start,winding,checkpoint,collisions,finished,startPhase,finishPhase\n"
        << std::setprecision(17);
    for (const auto& row : states) {
        const auto& s = row.state;
        std::string keys;
        if (row.tick) {
            int action = result.keys[row.tick - 1];
            input << action << '\n';
            keys = actions[action].keys;
        }
        csv << row.tick << ',' << keys << ',' << s.p.x << ',' << s.p.z << ',' << s.vx << ','
            << s.vz << ',' << s.yaw << ',' << s.omega << ',' << row.start << ',' << row.winding
            << ',' << row.checkpoint << ',' << row.collisions << ',' << row.finished << ',' << row.startPhase << ',' << row.finishPhase << '\n';
    }
    std::cout << (last.finished ? "giro_completo" : "parziale")
              << " tick_totali=" << last.tick << " tick_partenza=" << last.start
              << " avvolgimento=" << last.winding;
    if (last.finished)
        std::cout << " tick_giro=" << last.tick - last.start
                  << " secondi=" << std::fixed << std::setprecision(6) << last.elapsedTicks() * dt;
    std::cout << '\n';
}

#include "trace.hpp"

int main(int argc, char** argv) {
    try {
        if (argc < 9 || argc > 10) {
            std::cerr << "Usage: raceline MAP COURSE OUTPUT WIDTH CHUNK HORIZON TRIALS SEED [INCUMBENT.tas]\n";
            return 2;
        }
        Map map(argv[1]);
        Course course(argv[2]);
        if (std::getenv("RACE_NO_JUMP_GUIDE")) course.jumpGuide.reset();
        if (!map.surface(course.spawn.p) || map.overlaps(course.spawn.p))
            throw std::runtime_error("Invalid spawn");
        int width = std::stoi(argv[4]), chunk = std::stoi(argv[5]), horizon = std::stoi(argv[6]);
        int trials = std::stoi(argv[7]);
        std::mt19937 rng(std::stoul(argv[8]));
        if (width < 0 || chunk <= 0 || horizon <= 0 || trials < 0 || (!width && argc != 10))
            throw std::runtime_error("Invalid search parameters");
        const char* configuredCheckpoint = std::getenv("RACE_CHECKPOINT");
        std::string checkpointPath = configuredCheckpoint ? configuredCheckpoint : "";
        Probe probe(std::getenv("RACE_PROBE"));
        const bool unpruned = std::getenv("RACE_UNPRUNED") != nullptr;
        Result result;
        if (argc == 10) {
            result = load(map, course, argv[9]);
        }
        const Result incumbent = std::getenv("RACE_GLOBAL")
            ? load(map, course, std::getenv("RACE_GLOBAL")) : result;
        if (incumbent.run.finished) publishInputs(incumbent.keys, checkpointPath);
        if (const char* donor = std::getenv("RACE_JOIN"); donor && result.run.finished) {
            result = joinReplays(map, course, result, load(map, course, donor), checkpointPath);
            save(map, course, result, argv[3]);
            return 0;
        }
        if (const char* trace = std::getenv("RACE_TRACE")) {
            if (std::getenv("RACE_CLEAN") && incumbent.run.collisions)
                throw std::runtime_error("A collision-free reference replay is required");
            result = reconstructTrace(map, course, incumbent, trace, width);
            save(map, course, result, argv[3]);
            return 0;
        }
        if (const char* request = std::getenv("RACE_SWEEP"); request && incumbent.run.finished && width) {
            const int phase = std::max(0, std::atoi(request)) % 10;
            const char* focusSetting = std::getenv("RACE_SWEEP_FOCUS");
            const int focus = focusSetting ? std::stoi(focusSetting) : -1;
            if (focus < -1 || focus >= 10) throw std::runtime_error("Invalid sweep focus");
            std::ofstream windows;
            if (const char* report = std::getenv("RACE_SWEEP_REPORT")) {
                windows.open(report);
                if (!windows) throw std::runtime_error("Cannot write sector report");
            }
            const int offsets[] = {7, 0, 2};
            const int lengths[] = {phase % 2 ? -36 : 32, 58, -52};
            const double side = phase % 2 ? -.8 : .8;
            for (int attempt = 0; attempt < 3; ++attempt) {
                const int adjacent = phase % 2 && focus > 0 ? focus-1 : std::min(focus+1, 9);
                const int sector = focus < 0 ? (phase+offsets[attempt])%10 : attempt == 1 ? adjacent : focus;
                const double lateral = attempt == 0 ? 0. : (focus >= 0 && attempt == 2 ? -side : side);
                const int gain = focus >= 0 && attempt == 2 ? 2 : 1;
                const int span = focus >= 0 ? lengths[attempt] : 0;
                auto candidate = retimeSector(map, course, result, width, sector, 10, gain, lateral, 0, span);
                if (windows.is_open())
                    windows << sector << ' ' << std::max(0., result.run.elapsedTicks()-candidate.run.elapsedTicks()) << '\n';
                if (timeKey(candidate.run) < timeKey(result.run)) {
                    result = std::move(candidate);
                    publishInputs(result.keys, checkpointPath);
                }
            }
            save(map, course, result, argv[3]);
            return 0;
        }
        if (const char* request = std::getenv("RACE_RETIME"); request && incumbent.run.finished && width) {
            std::istringstream settings(request);
            int sector, sectors, gain;
            if (!(settings >> sector >> sectors >> gain) || sectors < 1 || sectors > 100)
                throw std::runtime_error("Invalid sector settings");
            double lateral = 0;
            int shape = 0;
            if (settings >> lateral) {
                if (!(settings >> shape) || !std::isfinite(lateral) || std::abs(lateral) > 5 || shape < 0 || shape > 2)
                    throw std::runtime_error("Invalid line variant");
            }
            result = retimeSector(map, course, incumbent, width, sector, sectors, gain, lateral, shape);
            publishInputs(result.keys, checkpointPath);
            save(map, course, result, argv[3]);
            return 0;
        }
        if (width) {
            auto tuning = [](const char* key, double fallback) {
                const char* value = std::getenv(key);
                return value ? std::stod(value) : fallback;
            };
            Guide guide(map, course, tuning("RACE_CLEARANCE", .035), tuning("RACE_BLEND", 0) != 0,
                        tuning("RACE_ICE_BIAS", 0), tuning("RACE_MOMENTUM", .035),
                        tuning("RACE_GAIN_LIMIT", 0));
            int prefix = int(tuning("RACE_PREFIX", 0));
            if (const char* event = std::getenv("RACE_BRAKING_SECTOR"); event && incumbent.run.finished) {
                prefix = brakingPrefix(replay(map, course, incumbent.keys), horizon, std::max(1, std::atoi(event)));
                std::cerr << "Nuova ricerca prima del rallentamento, dal tick " << prefix << '\n';
            }
            result = beamSearch(map, course, guide, width, chunk, horizon,
                                tuning("RACE_LOOKAHEAD", .35), rng, result, incumbent, checkpointPath,
                                unpruned, probe, prefix, std::clamp(tuning("RACE_VARIATION", 0), 0., .25),
                                std::getenv("RACE_DIVERSE") != nullptr,
                                std::getenv("RACE_EXITS") != nullptr,
                                std::getenv("RACE_ASSESS_WALLS") != nullptr);
        }
        result = improve(map, course, std::move(result), trials, rng, checkpointPath, probe, incumbent);
        if (const char* route = std::getenv("RACE_ROUTE"); route && result.run.finished && !result.run.collisions)
            publishInputs(result.keys, route);
        if (const char* alternate = std::getenv("RACE_CANDIDATE");
            alternate && result.run.finished && incumbent.run.finished &&
            timeKey(incumbent.run) < timeKey(result.run))
            save(map, course, result, alternate);
        if (incumbent.run.finished && (!result.run.finished || timeKey(incumbent.run) < timeKey(result.run)))
            result = incumbent;
        if (result.run.finished) publishInputs(result.keys, checkpointPath);
        save(map, course, result, argv[3]);
        return result.run.finished ? 0 : 1;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 2;
    }
}
