#include "physics.hpp"
#include <iostream>
#include <unordered_set>
#include <tuple>

constexpr int minX=-205,minZ=-3460,W=190,D=820;
constexpr double H=halfHull;
struct Box {double x0,x1,z0,z1; int kind;};
struct Tile {bool ice=false; std::vector<Box> blocks;};
Tile tiles[D][W];
const Tile empty;
const Tile& tile(int x,int z){
    if (x<minX || x>=minX+W || z<minZ || z>=minZ+D) return empty;
    return tiles[z-minZ][x-minX];
}
int support(Point p) {
    int count=0;
    for (int x=std::floor(p.x-H);x<std::ceil(p.x+H);++x)
        for (int z=std::floor(p.z-H);z<std::ceil(p.z+H);++z) count+=tile(x,z).ice;
    return count;
}
struct Node {State s; int path=0, contacts=0; double score=0;};
struct Link {int parent,action;};
bool move(State& s,bool xAxis,int& hits) {
    double& p=xAxis?s.p.x:s.p.z;
    const double q=xAxis?s.p.z:s.p.x;
    double& v=xAxis?s.vx:s.vz;
    const double to=p+dt*v;
    if(v==0) return true;
    double end=to;
    const int lo=std::floor(std::min(p,to)-H), hi=std::ceil(std::max(p,to)+H);
    for(int i=lo;i<hi;++i) for(int j=std::floor(q-H);j<std::ceil(q+H);++j) {
        for(const auto& b:tile(xAxis?i:j,xAxis?j:i).blocks) {
            const double a=xAxis?b.x0:b.z0,e=xAxis?b.x1:b.z1;
            if (q+H<=(xAxis?b.z0:b.x0)||q-H>=(xAxis?b.z1:b.x1)) continue;
            if(v>0&&p+H<=a&&to+H>a) end=std::min(end,a-H);
            if(v<0&&p-H>=e&&to-H<e) end=std::max(end,e+H);
        }
    }
    if(end!=to){
        if (std::abs(v)>7) return false;
        ++hits;
        v=0;
    }
    const double from=p;
    const int checks=std::max(1,int(std::ceil(std::abs(end-from)*3)));
    for(int i=1;i<=checks;++i) {
        p=from+(end-from)*i/checks;
        if(!support(s.p)) return false;
    }
    p=end;
    return true;
}
bool advance(Node& n,int a){
    auto& s=n.s;
    const int count=support(s.p);
    if(count<=0) return false;
    constexpr auto drag=contactMeans(.989f);
    State local{{-s.p.x,-s.p.z},s.yaw,-s.vx,-s.vz,s.omega};
    minecraftThrust(local,drag[count],actions[a],0,count);
    s.vx=-local.vx; s.vz=-local.vz; s.yaw=local.yaw; s.omega=local.omega;
    const bool xFirst=std::abs(s.vx)>=std::abs(s.vz);
    return move(s,xFirst,n.contacts)&&move(s,!xFirst,n.contacts);
}
struct Hash{
    size_t operator()(const std::array<int,6>& a)const{
        size_t h=0;for(int v:a)h^=size_t(v)+0x9e3779b9+(h<<6)+(h>>2);return h;
    }
};
struct Aim {Point p; double tx,tz,progress,speed;};
std::vector<Aim> aims;
std::vector<int> nearby[D][W];
void buildGuide(const std::vector<std::array<double,3>>& points){
    double progress=0;
    for (size_t i=1;i<points.size();++i) {
        auto [x,z,speed]=points[i-1];auto [nx,nz,nextSpeed]=points[i];
        const double dx=nx-x,dz=nz-z,len=std::hypot(dx,dz);
        int count=std::ceil(len*4);
        for(int j=0;j<count;++j){
            double t=double(j)/count;
            Aim a{{x+t*dx,z+t*dz},dx/len,dz/len,progress+t*len,speed+t*(nextSpeed-speed)};
            int at=aims.size();
            aims.push_back(a);
            int px=std::floor(a.p.x),pz=std::floor(a.p.z);
            for(int v=std::max(minZ,pz-5);v<std::min(minZ+D,pz+6);++v)
                for(int u=std::max(minX,px-5);u<std::min(minX+W,px+6);++u)
                    nearby[v-minZ][u-minX].push_back(at);
        }
        progress+=len;
    }
}
const Aim* guide(Point p){
    int x=std::floor(p.x)-minX,z=std::floor(p.z)-minZ;
    if(x<0||x>=W||z<0||z>=D) return nullptr;
    double best=16;
    const Aim* result=nullptr;
    for(int i:nearby[z][x]){
        auto& a=aims[i];double dx=p.x-a.p.x,dz=p.z-a.p.z,d=dx*dx+dz*dz;
        if(d<best){best=d;result=&a;}
    }
    return result;
}
int main(int argc,char** argv){
    std::ifstream map(argv[1]),line(argv[2]),source(argv[3]);
    char type; int x,z;
    while(map>>type>>x>>z){
        auto& t=tiles[z-minZ][x-minX];
        if(type=='I') t.ice=true;
        else {Box b; map>>b.x0>>b.x1>>b.z0>>b.z1; t.blocks.push_back(b);}
    }
    std::vector<std::array<double,3>> points;
    std::array<double,3> point;
    while(line>>point[0]>>point[1]>>point[2])points.push_back(point);
    buildGuide(points);
    const double straightCap=argc>9?std::stod(argv[9]):26.;
    const double exitBoost=argc>10?std::stod(argv[10]):0.;
    const int width=std::stoi(argv[5]), prefix=std::stoi(argv[6]);
    const double trackWeight=std::stod(argv[7]), speedWeight=std::stod(argv[8]);
    const Node spawn{{{-24.508,-3451.108},0,0,0,0}};
    auto begin=spawn;
    std::vector<int> keys;
    for(int i=0,a;i<prefix;++i){
        if(!(source>>a)||!advance(begin,a)) return 2;
        keys.push_back(a);
    }
    std::vector<Node> beam{begin};
    std::vector<Link> paths{{0,0}};
    struct Offer {Node node;int action;};
    std::vector<Offer> offers;
    for(int tick=prefix+1;tick<1600&&!beam.empty();++tick){
        offers.clear();
        for(const auto& parent:beam)for(int a=0;a<12;++a){
            auto n=parent;
            if(!advance(n,a))continue;
            auto& s=n.s;
            // The marker begins at X -183. The hull reaches it at -181.3125.
            if(s.p.x <= -181.3125 && s.p.z>-2676.7 && s.p.z<-2674.3){
                std::vector<int> tail{a};
                for(int p=n.path;p;p=paths[p].parent)tail.push_back(paths[p].action);
                keys.insert(keys.end(),tail.rbegin(),tail.rend());
                std::ofstream tas(argv[4]),csv(std::string(argv[4])+".csv");
                csv.precision(16);csv<<"tick,input,x,z,yaw,vx,vz,contacts\n";
                auto state=spawn;int j=0;
                for(int k:keys){
                    tas<<k<<'\n';if(!advance(state,k))return 3;auto& b=state.s;
                    csv<<++j<<','<<k<<','<<b.p.x<<','<<b.p.z<<','<<b.yaw<<','<<b.vx<<','<<b.vz<<','<<state.contacts<<'\n';
                }
                std::cout<<tick<<" ticks "<<s.p.x<<" "<<s.p.z<<" "<<s.vx<<" "<<n.contacts<<" contacts\n";
                return 0;
            }
            auto aim=guide(s.p);
            if(!aim)continue;
            const auto [p,rawTx,rawTz,progress,speed]=*aim;
            const bool cake=s.p.z<-2697;
            const double tx=cake?0.:rawTx,tz=cake?1.:rawTz;
            const double f=s.vx*tx+s.vz*tz,lateral=s.vz*tx-s.vx*tz;
            const double dx=s.p.x-p.x,dz=s.p.z-p.z,off=dz*tx-dx*tz;
            const double intended=std::atan2(-tx,tz)/radians;
            const double yaw=std::remainder(s.yaw-intended,360.);
            const double ahead=std::max(0.,f)*.09;
            auto future=cake?guide({s.p.x,s.p.z+ahead}):
                &aims[std::min<size_t>(aims.size()-1,aim-aims.data()+int(ahead*4))];
            if (!future) continue;
            const double predX=s.p.x+s.vx*.09-future->p.x,predZ=s.p.z+s.vz*.09-future->p.z;
            const double dev=cake?predX:predZ*future->tx-predX*future->tz;
            const double overspeed=std::max(0.,f-speed);
            if (s.p.x < -39 && s.p.z > -2678) {
                auto targetZ=[](double x){
                    auto ease=[](double t){t=std::clamp(t,0.,1.);return t*t*(3-2*t);};
                    const double south=-2674.35,north=-2676.65;
                    if(x>-56) return -2675.52+(south+2675.52)*ease((-x-43)/13);
                    if(x>-90.1) return south;
                    if(x>-109) return south+(north-south)*ease((-x-90.1)/14.);
                    if(x>-161.7) return north;
                    return north+1.12*ease((-x-161.7)/13.);
                };
                const double v=-s.vx, y=targetZ(s.p.x), yAhead=targetZ(s.p.x-v*.11);
                const double err=s.p.z-y, futureErr=s.p.z+s.vz*.15-targetZ(s.p.x-v*.15);
                const double desired=(yAhead-y)/.11-err*3.;
                const double excessSpeed=std::max(0.,v-std::sqrt(36.+10.*std::max(0.,s.p.x+181.3125)));
                const double nextYaw=std::clamp(90.-(desired-s.vz)*20.,5.,175.)+(s.p.x<-151 && excessSpeed>0.65 ? 165. : 0.);
                const double yawError=std::remainder(s.yaw-nextYaw,360.);
                double vLimit=straightCap;
                if (s.p.x<-122 || s.p.x>-77) vLimit+=11.;
                if (s.p.x<-125) vLimit+=exitBoost;
                if (argc>11 && s.p.x<-142)
                    vLimit=std::min(vLimit,std::sqrt(36.+2.*5.*std::max(0.,s.p.x+181.3125)));
                const double excess=std::max(0.,v-vLimit);
                if (argc>11 && s.p.x<-178 && v>vLimit+3.) continue;
                n.score=-.3*progress-.06*v+trackWeight*(err*err+2.*futureErr*futureErr)
                    +(s.p.x<-150?18.:3.)*excess*excess+2.5*(s.vz-desired)*(s.vz-desired)
                    +.007*yawError*yawError+.033*s.omega*s.omega+.07*n.contacts;
            } else {
                n.score=-.23*progress-.06*f+trackWeight*(off*off+.95*dev*dev)
                    +speedWeight*overspeed*overspeed+.013*lateral*lateral
                    +.00006*yaw*yaw+.003*s.omega*s.omega+.07*n.contacts;
            }
            offers.push_back({n,a});
        }
        beam.clear();
        auto order=[](const Offer& a,const Offer& b){return a.node.score<b.node.score;};
        std::unordered_set<std::array<int,6>,Hash> seen;
        for(auto it=offers.begin();it!=offers.end()&&int(beam.size())<width;){
            auto end=it+std::min<std::ptrdiff_t>(width*2,offers.end()-it);
            if(end!=offers.end())std::nth_element(it,end,offers.end(),order);
            std::sort(it,end,order);
            for(;it!=end&&int(beam.size())<width;++it){
                auto n=it->node;auto s=n.s;
                if(!seen.insert({int(std::floor(s.p.x*42)),int(std::floor(s.p.z*42)),
                    int(std::floor(s.vx*4)),int(std::floor(s.vz*4)),
                    int(std::floor(std::remainder(s.yaw,360.)*1.5)),
                    int(std::floor(s.omega*4))}).second)continue;
                paths.push_back({n.path,it->action});
                n.path=int(paths.size())-1;
                beam.push_back(n);
            }
        }
        if(beam.empty())std::cerr<<"empty at "<<tick<<'\n';
        else if(tick%10==0){
            auto s=beam.front().s;
            std::cerr<<tick<<' '<<s.p.x<<' '<<s.p.z<<' '<<s.vx<<' '<<s.vz<<' '<<s.yaw<<'\n';
        }
    }
    return 1;
}
