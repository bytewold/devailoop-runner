# Sourced by the steps of .github/workflows/helm.yml that expect the chart to refuse its values.

# refused <part of the message> <command...>: the command must fail and say that message, so that a chart that fails
# to render for another reason is not taken for the refusal that is meant.
refused() {
  local want=$1 said
  shift
  if said=$("$@" 2>&1); then echo "helm template should have refused: $*"; exit 1; fi
  case $said in
    *"$want"*) ;;
    *) printf 'helm template failed, but not with "%s": %s\n%s\n' "$want" "$*" "$said"; exit 1 ;;
  esac
}
