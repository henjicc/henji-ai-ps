//go:build windows

package appinstall

import (
	"errors"
	"fmt"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	hjpsExtension      = ".hjps"
	hjpsProgID         = "HenjiAI.PS.Extension"
	hjpsFriendlyType   = "痕迹 AI Photoshop 扩展包"
	hjpsOpenMenuLabel  = "安装到 痕迹AI - PS版"
	hjpsContentType    = "application/vnd.henjicc.hjps"
	hjpsDocIconIndex   = 1
	shcneAssocChanged  = 0x08000000
	shcnfIDList        = 0x0000
)

var (
	shell32Assoc       = windows.NewLazySystemDLL("shell32.dll")
	procSHChangeNotify = shell32Assoc.NewProc("SHChangeNotify")
)

// RegisterHJPSFileAssociation registers per-user HKCU file association for .hjps extension packages
// (no UAC required), binding Windows Explorer icon group #2 (`<exePath>,1`) and double-click open
// action (`"<exePath>" --install-ext "%1"`).
func RegisterHJPSFileAssociation(exePath string) error {
	cleanExe := cleanPathAbs(exePath)
	if cleanExe == "" {
		return errors.New("可执行文件路径为空")
	}
	if err := registerHJPSFileAssociationAt(registry.CURRENT_USER, `Software\Classes`, cleanExe); err != nil {
		return err
	}
	notifyShellAssocChanged()
	return nil
}

// UnregisterHJPSFileAssociation removes per-user HKCU .hjps file association keys owned by this app.
func UnregisterHJPSFileAssociation() error {
	if err := unregisterHJPSFileAssociationAt(registry.CURRENT_USER, `Software\Classes`); err != nil {
		return err
	}
	notifyShellAssocChanged()
	return nil
}

func notifyShellAssocChanged() {
	_, _, _ = procSHChangeNotify.Call(shcneAssocChanged, shcnfIDList, 0, 0)
}

func registerHJPSFileAssociationAt(root registry.Key, classesBase, exePath string) error {
	base := strings.TrimRight(classesBase, `\`)
	extKeyPath := base + `\` + hjpsExtension
	progKeyPath := base + `\` + hjpsProgID

	extKey, _, err := registry.CreateKey(root, extKeyPath, registry.SET_VALUE)
	if err != nil {
		return fmt.Errorf("写入 .hjps 扩展名关联失败：%w", err)
	}
	if err := extKey.SetStringValue("", hjpsProgID); err != nil {
		_ = extKey.Close()
		return err
	}
	_ = extKey.SetStringValue("Content Type", hjpsContentType)
	_ = extKey.SetStringValue("PerceivedType", "compressed")
	_ = extKey.Close()

	progKey, _, err := registry.CreateKey(root, progKeyPath, registry.SET_VALUE)
	if err != nil {
		return fmt.Errorf("写入 %s ProgID 失败：%w", hjpsProgID, err)
	}
	if err := progKey.SetStringValue("", hjpsFriendlyType); err != nil {
		_ = progKey.Close()
		return err
	}
	_ = progKey.Close()

	iconKey, _, err := registry.CreateKey(root, progKeyPath+`\DefaultIcon`, registry.SET_VALUE)
	if err != nil {
		return fmt.Errorf("写入 .hjps 图标关联失败：%w", err)
	}
	if err := iconKey.SetStringValue("", fmt.Sprintf(`"%s",%d`, exePath, hjpsDocIconIndex)); err != nil {
		_ = iconKey.Close()
		return err
	}
	_ = iconKey.Close()

	openKey, _, err := registry.CreateKey(root, progKeyPath+`\shell\open`, registry.SET_VALUE)
	if err != nil {
		return fmt.Errorf("写入 .hjps 打开动作失败：%w", err)
	}
	_ = openKey.SetStringValue("", hjpsOpenMenuLabel)
	_ = openKey.SetStringValue("Icon", fmt.Sprintf(`"%s",0`, exePath))
	_ = openKey.Close()

	cmdKey, _, err := registry.CreateKey(root, progKeyPath+`\shell\open\command`, registry.SET_VALUE)
	if err != nil {
		return fmt.Errorf("写入 .hjps 启动命令失败：%w", err)
	}
	if err := cmdKey.SetStringValue("", fmt.Sprintf(`"%s" --install-ext "%%1"`, exePath)); err != nil {
		_ = cmdKey.Close()
		return err
	}
	_ = cmdKey.Close()
	return nil
}

func unregisterHJPSFileAssociationAt(root registry.Key, classesBase string) error {
	base := strings.TrimRight(classesBase, `\`)
	extKeyPath := base + `\` + hjpsExtension
	progKeyPath := base + `\` + hjpsProgID

	// Only remove .hjps extension mapping if it still points to our ProgID.
	if extKey, err := registry.OpenKey(root, extKeyPath, registry.QUERY_VALUE); err == nil {
		val, _, _ := extKey.GetStringValue("")
		_ = extKey.Close()
		if strings.EqualFold(strings.TrimSpace(val), hjpsProgID) {
			deleteRegistryTree(root, extKeyPath)
		}
	}
	deleteRegistryTree(root, progKeyPath)
	return nil
}

func deleteRegistryTree(root registry.Key, subkey string) {
	k, err := registry.OpenKey(root, subkey, registry.ENUMERATE_SUB_KEYS)
	if err != nil {
		return
	}
	subNames, _ := k.ReadSubKeyNames(-1)
	_ = k.Close()
	for _, name := range subNames {
		deleteRegistryTree(root, subkey+`\`+name)
	}
	_ = registry.DeleteKey(root, subkey)
}
