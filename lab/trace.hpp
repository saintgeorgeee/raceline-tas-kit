// Included after the replay and Result helpers in search.cpp.
class TraceBins {
    using Key = std::array<int, 9>;
    struct Bucket {
        Key key;
        int tick = 0;
    };
    std::vector<Bucket> bins;
public:
    explicit TraceBins(size_t width) {
        size_t capacity = 1;
        while (capacity < 2*width) capacity *= 2;
        bins.resize(capacity);
    }

    bool insert(const Key& key, int tick) {
        const size_t mask = bins.size()-1;
        size_t slot = StateBinHash{}(key) & mask;
        while (bins[slot].tick == tick) {
            if (bins[slot].key == key) return false;
            slot = (slot+1) & mask;
        }
        bins[slot] = {key, tick};
        return true;
    }
};

Result followTrace(const Map& map, const Course& course, const Result& incumbent,
                   const std::vector<Run>& baseline, int from, int rejoin,
                   const std::vector<State>& target, int width) {
    const int length = int(target.size())-1;
    const bool clean = std::getenv("RACE_CLEAN") != nullptr;
    const bool deferChecks = clean && !std::getenv("RACE_TRACE_EAGER");
    const char* progressSetting = std::getenv("RACE_TRACE_PROGRESS");
    const double progressWeight = progressSetting ? std::stod(progressSetting) : 0.;
    if (!std::isfinite(progressWeight) || progressWeight < 0.)
        throw std::runtime_error("Invalid trace progress weight");
    const bool project = progressWeight > 0 || std::getenv("RACE_TRACE_PROJECT") != nullptr;
    const bool spatial = std::getenv("RACE_TRACE_SPATIAL") != nullptr;
    const bool finishFocus = std::getenv("RACE_TRACE_FINISH") != nullptr;
    Probe probe(std::getenv("RACE_PROBE"));
    auto distance = [](const State& a, const State& b) {
        const double dx = a.p.x - b.p.x, dz = a.p.z - b.p.z;
        const double dvx = a.vx - b.vx, dvz = a.vz - b.vz;
        const double yaw = std::remainder(a.yaw - b.yaw, 360.);
        const double omega = a.omega - b.omega;
        return dx*dx + dz*dz + .07*(dvx*dvx + dvz*dvz) + .006*yaw*yaw + .055*omega*omega;
    };
    if (distance(baseline[from].state, target.front()) > 1e-8 ||
        (rejoin >= 0 && distance(baseline[rejoin].state, target.back()) > 1e-8))
        throw std::runtime_error("Relaxed trajectory endpoints do not match the baseline");

    struct Branch {
        Run run;
        size_t path;
        double score;
    };
    struct Candidate {
        Run run;
        size_t parent;
        double score;
        int action;
        float projected;
    };
    std::vector<Link> paths(1);
    std::vector<Branch> beam{{baseline[from],0,0}};
    std::vector<Branch> selected;
    selected.reserve(width);
    const bool explore = std::getenv("RACE_ALLOW_SLOWER") != nullptr;
    Result best = explore ? Result{} : incumbent;
    TraceBins visited(width);
    std::vector<Candidate> candidates;
    struct Ranked { double score; size_t index; };
    std::vector<Ranked> ranking;
    int completed = 0;
    int depth = 0;
    uint64_t branches = 0;
    uint64_t checks = 0;
    auto recover = [&](size_t path) {
        std::vector<int> keys;
        for (; path; path=paths[path].parent) keys.push_back(paths[path].action);
        std::reverse(keys.begin(), keys.end());
        keys.insert(keys.begin(), incumbent.keys.begin(), incumbent.keys.begin()+from);
        return keys;
    };
    auto validate = [&](Run& run, Point previous) {
        ++checks;
        run.state.p = previous;
        const Motion motion = moveBoat(run.state, map, course.nativeYaw);
        return !motion.collisions && recordMotion(run, previous, motion, map, course);
    };
    auto accept = [&](const Run& run, size_t path, auto first, auto last, int extra) {
        if (!run.finished || (clean && run.collisions)) return;
        ++completed;
        if (explore && run.elapsedTicks() > incumbent.run.elapsedTicks() + 3) return;
        if (best.run.finished && timeKey(run) >= timeKey(best.run)) return;
        best = {run, recover(path)};
        best.keys.insert(best.keys.end(),first,last);
        best.keys.insert(best.keys.end(),extra,0);
    };
    for (int tick = 1; tick <= length && !beam.empty(); ++tick) {
        depth = tick;
        candidates.clear();
        candidates.reserve(beam.size() * std::size(actions));
        const auto& aim = target[tick];
        const double speed = std::max(1., std::hypot(aim.vx, aim.vz));
        const double ux = aim.vx/speed, uz = aim.vz/speed;
        const auto& before = target[tick-1];
        const auto& after = target[std::min(tick+1, length)];
        const double invSpan = tick < length ? .5 : 1.;
        const double ax = (after.vx-before.vx)*invSpan, az = (after.vz-before.vz)*invSpan;
        const double turnAccel = (after.omega-before.omega)*invSpan;
        for (size_t index = 0; index < beam.size(); ++index) {
            const auto& parent = beam[index];
            const Point previous = parent.run.state.p;
            int count = 0;
            const double drag = drivingSurface(map, course, previous, count);
            if (!drag) continue;
            for (int action = 0; action < int(std::size(actions)); ++action) {
                ++branches;
                Run run = parent.run;
                applyThrust(run.state, drag, actions[action], course.nativeYaw, count);
                if (deferChecks) {
                    run.state.p = unobstructedPosition(run.state);
                    auto crossesZ = [&](const Line& line) {
                        return (previous.z-line.z)*line.direction < 0. &&
                               (run.state.p.z-line.z)*line.direction >= 0.;
                    };
                    // Check timing crossings even when their tracking score is poor.
                    if (crossesZ(course.finish) || (!run.start && crossesZ(course.start))) {
                        if (!validate(run, previous)) continue;
                    }
                } else {
                    ++checks;
                    const Motion motion = moveBoat(run.state, map, course.nativeYaw);
                    if (!recordMotion(run, previous, motion, map, course) || (clean && run.collisions))
                        continue;
                }
                if (run.finished) {
                    accept(run, parent.path, &action, &action+1, 0);
                    continue;
                }
                double error;
                float projected = 0.f;
                if (progressWeight > 0) {
                    const auto& s = run.state;
                    const double dx = s.p.x-aim.p.x, dz = s.p.z-aim.p.z;
                    const double along = dx*ux + dz*uz;
                    // Compare motion at the point the boat has actually reached.
                    const double phase = spatial && speed > 4. ?
                        std::clamp(along/(speed*dt), -4., 4.) : 0.;
                    const double dvx = s.vx-aim.vx-phase*ax, dvz = s.vz-aim.vz-phase*az;
                    const double lateral = dz*ux - dx*uz - .5*dt*(az*ux-ax*uz)*phase*phase;
                    const double forward = dvx*ux + dvz*uz, drift = dvz*ux - dvx*uz;
                    const double yaw = std::remainder(s.yaw-aim.yaw-aim.omega*phase, 360.);
                    const double omega = s.omega-aim.omega-turnAccel*phase;
                    const double lead = along + .22*forward;
                    const double nearDrift = lateral+.45*drift, farDrift = lateral+.8*drift;
                    const double farYaw = yaw+24*omega;
                    error = 2*lateral*lateral + .7*nearDrift*nearDrift + (spatial ? .085 : .12)*along*along
                          - progressWeight*lead + .025*(forward*forward+drift*drift)
                          + .006*yaw*yaw + .035*omega*omega;
                    projected = float(.6*error + .25*farDrift*farDrift + .003*farYaw*farYaw
                                      - .3*progressWeight*lead);
                    if (finishFocus && tick > length-32) {
                        const double xDrift = dx+.2*dvx;
                        projected = float(.18*error + .55*(dx*dx+xDrift*xDrift)
                                          - course.finish.direction*(dz+.24*dvz));
                    }
                } else {
                    error = distance(run.state, aim);
                    const auto& state = run.state;
                    if (tick > length-35) {
                        const double yaw = std::remainder(state.yaw-aim.yaw+45*(state.omega-aim.omega),360.);
                        error += .004*yaw*yaw;
                    }
                    if (project) {
                        const double x = state.p.x-aim.p.x + .85*(state.vx-aim.vx);
                        const double z = state.p.z-aim.p.z + .85*(state.vz-aim.vz);
                        const double yaw = std::remainder(state.yaw-aim.yaw+24*(state.omega-aim.omega),360.);
                        projected = float(.5*error + .24*(x*x+z*z) + .009*yaw*yaw);
                    }
                }
                candidates.push_back({run,index,error + .2*parent.score,action,projected});
            }
        }
        selected.clear();
        // Rank only the candidates needed to fill the beam after deduplication.
        auto select = [&](int capacity, auto score) {
            ranking.resize(candidates.size());
            for (size_t i = 0; i < candidates.size(); ++i) ranking[i] = {score(candidates[i]), i};
            auto order = [](const Ranked& a, const Ranked& b) {
                return std::tie(a.score, a.index) < std::tie(b.score, b.index);
            };
            auto next = ranking.begin();
            while (next != ranking.end() && int(selected.size()) < capacity) {
                const auto size = std::min<std::ptrdiff_t>(ranking.end() - next, 2LL * width);
                const auto limit = next + size;
                if (limit != ranking.end()) std::nth_element(next, limit, ranking.end(), order);
                std::sort(next, limit, order);
                for (; next != limit && int(selected.size()) < capacity; ++next) {
                    const auto& candidate = candidates[next->index];
                    const auto& parent = beam[candidate.parent];
                    Branch branch{candidate.run, 0, candidate.score};
                    if (branch.run.tick == parent.run.tick &&
                        !validate(branch.run, parent.run.state.p)) continue;
                    const auto& s = branch.run.state;
                    const auto key = std::array<int,9>{
                        int(std::floor(s.p.x*8)), int(std::floor(s.p.z*8)),
                        int(std::floor(s.vx*4)), int(std::floor(s.vz*4)),
                        int(std::floor(std::remainder(s.yaw,360.)*1.5)), int(std::floor(s.omega*4)),
                        branch.run.checkpoint, branch.run.winding, spatial ?
                            branch.run.start*16+int(branch.run.startPhase*16) : branch.run.start,
                    };
                    if (!visited.insert(key, tick)) continue;
                    paths.push_back({parent.path,candidate.action,1});
                    branch.path = paths.size()-1;
                    selected.push_back(branch);
                }
            }
        };
        // Candidate insertion order supplies the parent/action tie-break.
        const int projectedSlots = progressWeight > 0 ? width/3 : (project ? width/5 : 0);
        select(width - projectedSlots, [](const Candidate& a) { return a.score; });
        if (project) select(width, [](const Candidate& a) { return a.projected; });
        beam.swap(selected);
        if (!beam.empty() && probe.ready()) probe.publish(recover(beam.front().path));
    }

    if (rejoin >= 0) {
        for (const auto& branch : beam) {
            Run run = branch.run;
            auto suffix = incumbent.keys.begin()+rejoin;
            auto end = suffix;
            for (; end != incumbent.keys.end(); ++end) {
                if (!advance(run,*end,map,course)) break;
                if (run.finished) {
                    ++end;
                    break;
                }
            }
            int extra = 0;
            if (end == incumbent.keys.end()) {
                while (!run.finished && extra < 8 && advance(run,0,map,course)) ++extra;
            }
            accept(run, branch.path, suffix, end, extra);
        }
    }
    std::cerr << "Candidati alla fine del settore: " << beam.size()
              << ", arrivi validi: " << completed << ", diramazioni provate: " << branches
              << ", profondità: " << depth << '/' << length
              << ", controlli esatti: " << checks << '\n';
    return best.run.finished ? best : incumbent;
}

Result reconstructTrace(const Map& map, const Course& course, const Result& incumbent,
                        const std::string& filename, int width) {
    std::ifstream file(filename);
    int from, rejoin, length;
    const int ticks = int(incumbent.keys.size());
    if (!incumbent.run.finished || !(file >> from >> rejoin >> length) ||
        from < 0 || from >= ticks || length <= 0 || width <= 0 ||
        (rejoin == -1 ? length > ticks-from+24
                      : rejoin <= from || rejoin >= ticks || length >= rejoin-from))
        throw std::runtime_error("Invalid relaxed sector or baseline");
    std::vector<State> target(length+1);
    for (auto& s : target) {
        if (!(file >> s.p.x >> s.p.z >> s.vx >> s.vz >> s.yaw >> s.omega))
            throw std::runtime_error("Incomplete relaxed trajectory");
        for (double value : {s.p.x, s.p.z, s.vx, s.vz, s.yaw, s.omega})
            if (!std::isfinite(value)) throw std::runtime_error("Invalid relaxed trajectory state");
    }
    auto baseline = replay(map, course, incumbent.keys);
    return followTrace(map, course, incumbent, baseline, from, rejoin, target, width);
}

// Ask the discrete beam to follow the same corridor on a shorter timetable.
// Ease into and out of the change so the guide stays continuous at its ends.
Result retimeSector(const Map& map, const Course& course, const Result& incumbent,
                    int width, int sector, int sectors, int gain, double lateral = 0, int shape = 0,
                    int spanChange = 0) {
    auto baseline = replay(map, course, incumbent.keys);
    const int rejoin = int(baseline.size())-2;
    const int span = std::clamp(std::clamp(rejoin / 6, 32, 260)+spanChange, 32, 340);
    if (rejoin <= span || gain < 0 || (gain == 0 && lateral == 0) || gain >= span-2 || sector < 0 || sector >= sectors)
        return incumbent;
    const int from = sectors == 1 ? 0 : (rejoin-span) * sector / (sectors-1);
    const int end = from + span;
    const int length = span - gain;
    std::vector<State> target;
    target.reserve(baseline.size() - from - gain + 10);
    for (int i = 0; i <= length; ++i) {
        const double t = double(i)/length;
        const double ref = from + i + gain*t*t*(3-2*t);
        const int left = std::min(int(ref), end-1);
        const double fraction = ref-left;
        const auto& a = baseline[left].state;
        const auto& b = baseline[left+1].state;
        auto mix = [fraction](double x, double y) { return x + fraction*(y-x); };
        target.push_back({{mix(a.p.x,b.p.x),mix(a.p.z,b.p.z)},mix(a.yaw,b.yaw),
                          mix(a.vx,b.vx),mix(a.vz,b.vz),mix(a.omega,b.omega)});
    }
    if (lateral) {
        // Bias the offset toward the entry, middle, or exit of the window.
        std::vector<Point> shifts(target.size(), {0, 0});
        for (int i = 1; i < length; ++i) {
            const double t = double(i)/length;
            const double envelope = std::pow(std::sin(t * std::acos(-1.)), 2);
            const double profile = shape == 0 ? 1. : (shape == 1 ? 2*t : 2*(1-t));
            const auto& state = target[i];
            const double speed = std::hypot(state.vx, state.vz);
            if (speed < 1) continue;
            const double offset = lateral * envelope * profile;
            Point shift{-state.vz*offset/speed, state.vx*offset/speed};
            for (double scale : {1., .75, .5, .25}) {
                Point p{state.p.x+shift.x*scale, state.p.z+shift.z*scale};
                if (!map.overlaps(p) && map.surface(p)) {
                    shifts[i] = {shift.x*scale, shift.z*scale};
                    break;
                }
            }
        }
        for (int i = 1; i < length; ++i) {
            auto& state = target[i];
            state.p.x += shifts[i].x;
            state.p.z += shifts[i].z;
            state.vx += (shifts[i+1].x-shifts[i-1].x)/(2*dt);
            state.vz += (shifts[i+1].z-shifts[i-1].z)/(2*dt);
        }
    }
    target.front() = baseline[from].state;
    target.back() = baseline[end].state;
    for (int i = end+1; i < int(baseline.size()); ++i) target.push_back(baseline[i].state);
    State finish = baseline.back().state;
    // Guide a few ticks past the timing line so near misses can still finish.
    for (int i = 0; i < 10; ++i) {
        int count = 0;
        const double drag = drivingSurface(map, course, finish.p, count);
        if (drag) step(finish, map, drag, actions[0], course.nativeYaw, count);
        target.push_back(finish);
    }
    std::cerr << "Ricostruzione dal tick " << from << " al " << end
              << " · obiettivo " << gain << " tick · variazione laterale " << lateral << "\n";
    return followTrace(map, course, incumbent, baseline, from, -1, target, width);
}
