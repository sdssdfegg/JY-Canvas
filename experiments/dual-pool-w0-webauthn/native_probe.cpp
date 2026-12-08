#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <webauthn.h>
#include <bcrypt.h>
#include <winternl.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>
#include <sstream>
#include <iomanip>\n#include <cstdio>

#pragma comment(lib, "bcrypt.lib")

static std::vector<BYTE> RandomBytes(ULONG n) {
    std::vector<BYTE> b(n);
    if (BCryptGenRandom(nullptr, b.data(), n, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0)
        throw std::runtime_error("BCryptGenRandom failed");
    return b;
}
static std::string B64Url(const std::vector<BYTE>& in) {
    static const char* t="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    std::string o; unsigned int v=0; int bits=-6;
    for (BYTE c:in) { v=(v<<8)|c; bits+=8; while(bits>=0){o.push_back(t[(v>>bits)&63]);bits-=6;} }
    if(bits>-6)o.push_back(t[((v<<8)>>(bits+8))&63]);
    return o;
}
static void Write(const std::filesystem::path& p,const BYTE* b,size_t n) {
    std::ofstream f(p,std::ios::binary); if(!f) throw std::runtime_error("cannot write "+p.string());
    f.write(reinterpret_cast<const char*>(b),static_cast<std::streamsize>(n));
    if(!f) throw std::runtime_error("write failed "+p.string());
}
static void WriteText(const std::filesystem::path& p,const std::string& s) {
    Write(p,reinterpret_cast<const BYTE*>(s.data()),s.size());
}
static std::string WideToUtf8(PCWSTR w) {
    if(!w)return {};
    int n=WideCharToMultiByte(CP_UTF8,0,w,-1,nullptr,0,nullptr,nullptr);
    std::string s(n? n:0,'\0');
    if(n>1) { WideCharToMultiByte(CP_UTF8,0,w,-1,s.data(),n,nullptr,nullptr); s.pop_back(); }
    return s;
}
static std::string HrName(HRESULT hr) {
    PCWSTR p=WebAuthNGetErrorName(hr);
    std::ostringstream o; o<<"HRESULT=0x"<<std::hex<<std::uppercase<<static_cast<unsigned long>(hr);
    if(p)o<<" ("<<WideToUtf8(p)<<")";
    return o.str();
}
static std::string EscapeJson(const std::string& v) {
    std::string o;
    for(unsigned char c:v) {
        if(c=='\\'||c=='"'){o.push_back('\\');o.push_back(static_cast<char>(c));}
        else if(c=='\n')o+="\\n";
        else if(c=='\r')o+="\\r";
        else if(c=='\t')o+="\\t";
        else if(c<0x20) { char b[7]; std::snprintf(b,sizeof(b),"\\u%04x",c); o+=b; }
        else o.push_back(static_cast<char>(c));
    }
    return o;
}
static std::string Json(const std::string& challenge,const std::string& origin,const char* type) {
    return std::string("{\"type\":\"")+type+"\",\"challenge\":\""+challenge+
        "\",\"origin\":\""+EscapeJson(origin)+"\",\"crossOrigin\":false}";
}
static std::string GetArg(int argc,char**argv,const std::string& key,const std::string& fallback) {
    for(int i=1;i+1<argc;i++) if(argv[i]==key)return argv[i+1];
    return fallback;
}
static void Check(HRESULT hr,const char* where) {
    if(FAILED(hr)) { std::cerr<<where<<": "<<HrName(hr)<<"\n"; throw std::runtime_error(where); }
}
int main(int argc,char**argv) {
    try {
        const std::string rp=GetArg(argc,argv,"--rp","localhost");
        const std::string origin=GetArg(argc,argv,"--origin","http://localhost");
        const std::filesystem::path out=GetArg(argc,argv,"--out","w0-evidence");
        std::filesystem::create_directories(out);
        if(rp.empty()||origin.empty()) throw std::runtime_error("RP ID and Origin must not be empty");
        const int wn=MultiByteToWideChar(CP_UTF8,0,rp.c_str(),-1,nullptr,0);
        std::wstring wrp(wn?wn:0,L'\0'); if(wn>1) { MultiByteToWideChar(CP_UTF8,0,rp.c_str(),-1,wrp.data(),wn); wrp.pop_back(); }
        RTL_OSVERSIONINFOW vi{}; vi.dwOSVersionInfoSize=sizeof(vi);
        using RtlGetVersionFn=LONG(WINAPI*)(PRTL_OSVERSIONINFOW);
        auto rtl=reinterpret_cast<RtlGetVersionFn>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"),"RtlGetVersion"));
        if(rtl)rtl(&vi);
        SYSTEM_INFO si{}; GetNativeSystemInfo(&si);
        std::cout<<"Windows version: "<<vi.dwMajorVersion<<"."<<vi.dwMinorVersion
                 <<" build "<<vi.dwBuildNumber<<"\nArchitecture code: "<<si.wProcessorArchitecture<<"\n";
        std::cout<<"WebAuthn API version: "<<WebAuthNGetApiVersionNumber()<<"\n";
        for(int i=1;i<argc;i++) if(std::string(argv[i])=="--info") return 0;
        std::cout<<"RP ID: "<<rp<<"\nOrigin (caller-supplied clientData): "<<origin<<"\n";
        std::cout<<"IMPORTANT: Origin is caller-supplied in this native probe; this is not proof of trusted origin.\n";
        std::cout<<"A Windows Hello dialog may appear. Cancel must be treated as failure.\n";

        auto userId=RandomBytes(32);
        auto regChallenge=RandomBytes(32);
        auto regJson=Json(B64Url(regChallenge),origin,"webauthn.create");
        std::wstring wrpName=L"JY-CANVAS W0 LOCAL TEST";
        std::wstring userName=L"w0-test-user";
        std::wstring userDisplay=L"W0 local test account";
        WEBAUTHN_RP_ENTITY_INFORMATION rpInfo{};
        rpInfo.dwVersion=WEBAUTHN_RP_ENTITY_INFORMATION_CURRENT_VERSION;
        rpInfo.pwszId=wrp.c_str(); rpInfo.pwszName=wrpName.c_str();
        WEBAUTHN_USER_ENTITY_INFORMATION userInfo{};
        userInfo.dwVersion=WEBAUTHN_USER_ENTITY_INFORMATION_CURRENT_VERSION;
        userInfo.cbId=static_cast<DWORD>(userId.size()); userInfo.pbId=userId.data();
        userInfo.pwszName=userName.c_str(); userInfo.pwszDisplayName=userDisplay.c_str();
        WEBAUTHN_COSE_CREDENTIAL_PARAMETER param{};
        param.dwVersion=WEBAUTHN_COSE_CREDENTIAL_PARAMETER_CURRENT_VERSION;
        param.pwszCredentialType=WEBAUTHN_CREDENTIAL_TYPE_PUBLIC_KEY;
        param.lAlg=WEBAUTHN_COSE_ALGORITHM_ECDSA_P256_WITH_SHA256;
        WEBAUTHN_COSE_CREDENTIAL_PARAMETERS params{};
        params.cCredentialParameters=1; params.pCredentialParameters=&param;
        WEBAUTHN_CLIENT_DATA regClient{};
        regClient.dwVersion=WEBAUTHN_CLIENT_DATA_CURRENT_VERSION;
        regClient.cbClientDataJSON=static_cast<DWORD>(regJson.size());
        regClient.pbClientDataJSON=reinterpret_cast<PBYTE>(regJson.data());
        regClient.dwHashAlgId=WEBAUTHN_HASH_ALGORITHM_SHA_256;
        WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS make{};
        make.dwVersion=WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS_VERSION_1;
        make.dwTimeoutMilliseconds=120000;
        make.dwAuthenticatorAttachment=WEBAUTHN_AUTHENTICATOR_ATTACHMENT_PLATFORM;
        make.dwUserVerificationRequirement=WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED;
        make.dwAttestationConveyancePreference=WEBAUTHN_ATTESTATION_CONVEYANCE_PREFERENCE_NONE;
        PWEBAUTHN_CREDENTIAL_ATTESTATION att=nullptr;
        HRESULT hr=WebAuthNAuthenticatorMakeCredential(nullptr,&rpInfo,&userInfo,&params,&regClient,&make,&att);
        if(FAILED(hr)) { std::cerr<<"Registration "<<HrName(hr)<<"\\n"; if(FAILED(hr)) { std::cerr<<"Registration "<<HrName(hr)<<"\n"; Check(hr,"WebAuthNAuthenticatorMakeCredential"); }
        std::cout<<"Registration HRESULT=0x0 (S_OK)\n"; }\n        std::cout<<"Registration HRESULT=0x0 (S_OK)\\n";
        if(!att||!att->pbAttestationObject||!att->cbAttestationObject) throw std::runtime_error("empty attestation object");
        Write(out/"attestationObject.bin",att->pbAttestationObject,att->cbAttestationObject);
        Write(out/"registration-clientData.json",reinterpret_cast<const BYTE*>(regJson.data()),regJson.size());
        WriteText(out/"registration-challenge.txt",B64Url(regChallenge));
        WebAuthNFreeCredentialAttestation(att); att=nullptr;
        std::cout<<"Registration API: SUCCESS. Attestation object exported (public data only).\n";

        auto authChallenge=RandomBytes(32);
        auto authJson=Json(B64Url(authChallenge),origin,"webauthn.get");
        WEBAUTHN_CLIENT_DATA authClient{};
        authClient.dwVersion=WEBAUTHN_CLIENT_DATA_CURRENT_VERSION;
        authClient.cbClientDataJSON=static_cast<DWORD>(authJson.size());
        authClient.pbClientDataJSON=reinterpret_cast<PBYTE>(authJson.data());
        authClient.dwHashAlgId=WEBAUTHN_HASH_ALGORITHM_SHA_256;
        WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS get{};
        get.dwVersion=WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS_VERSION_1;
        get.dwTimeoutMilliseconds=120000;
        get.dwAuthenticatorAttachment=WEBAUTHN_AUTHENTICATOR_ATTACHMENT_PLATFORM;
        get.dwUserVerificationRequirement=WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED;
        PWEBAUTHN_ASSERTION assertion=nullptr;
        hr=WebAuthNAuthenticatorGetAssertion(nullptr,wrp.c_str(),&authClient,&get,&assertion);
        if(FAILED(hr)) { std::cerr<<"Assertion "<<HrName(hr)<<"\\n"; if(FAILED(hr)) { std::cerr<<"Assertion "<<HrName(hr)<<"\n"; Check(hr,"WebAuthNAuthenticatorGetAssertion"); }
        std::cout<<"Assertion HRESULT=0x0 (S_OK)\n"; }\n        std::cout<<"Assertion HRESULT=0x0 (S_OK)\\n";
        if(!assertion||!assertion->pbAuthenticatorData||!assertion->cbAuthenticatorData||
           !assertion->pbSignature||!assertion->cbSignature||!assertion->Credential.pbId||
           !assertion->Credential.cbId) throw std::runtime_error("assertion missing required fields");
        Write(out/"authenticatorData.bin",assertion->pbAuthenticatorData,assertion->cbAuthenticatorData);
        Write(out/"signature.bin",assertion->pbSignature,assertion->cbSignature);
        Write(out/"credentialId.bin",assertion->Credential.pbId,assertion->Credential.cbId);
        const BYTE* cd=assertion->pbClientDataJSON?assertion->pbClientDataJSON:reinterpret_cast<const BYTE*>(authJson.data());
        size_t cdn=assertion->pbClientDataJSON?assertion->cbClientDataJSON:authJson.size();
        Write(out/"assertion-clientData.json",cd,cdn);
        WriteText(out/"requested-rp-id.txt",rp);
        WriteText(out/"requested-origin.txt",origin);
        WriteText(out/"challenge-for-operator.txt",B64Url(authChallenge));
        WebAuthNFreeAssertion(assertion); assertion=nullptr;
        std::cout<<"Assertion API: SUCCESS. Public assertion data exported.\n";
        std::cout<<"Challenge (copy exactly for independent verifier): "<<B64Url(authChallenge)<<"\n";
        std::cout<<"Evidence directory: "<<std::filesystem::absolute(out).string()<<"\n";
        std::cout<<"NEXT: run w0_verify.exe <evidence-directory> on this folder.\n";
        std::cout<<"No private key is exported. This program does not read Credential Manager or browser data.\n";
        return 0;
    } catch(const std::exception& e) {
        std::cerr<<"FAIL-CLOSED: "<<e.what()<<"\n";
        return 2;
    }
}
